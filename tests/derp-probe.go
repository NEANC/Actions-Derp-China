// 在断网容器内用同一版本的 Tailscale 客户端验证 STUN 和双向 DERP 转发。
package main

import (
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"log"
	"net"
	"os"
	"time"

	"tailscale.com/derp"
	"tailscale.com/derp/derphttp"
	"tailscale.com/net/netmon"
	"tailscale.com/net/stun"
	"tailscale.com/types/key"
)

// 任一协议步骤失败都应中止验证。
func check(err error) {
	if err != nil {
		log.Fatal(err)
	}
}

// STUN 比 HTTPS 先启动，等待后者监听再读取临时证书。
func waitForDERP() {
	for range 50 {
		conn, err := net.DialTimeout("tcp", "127.0.0.1:1444", time.Second)
		if err == nil {
			conn.Close()
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	log.Fatal("DERP 未就绪")
}

// 核对 STUN 事务和实际映射的源地址。
func checkSTUN() {
	conn, err := net.Dial("udp4", "127.0.0.1:3478")
	check(err)
	defer conn.Close()
	var packet [1500]byte
	id := stun.NewTxID()
	check(conn.SetDeadline(time.Now().Add(3 * time.Second)))
	_, err = conn.Write(stun.Request(id))
	check(err)
	n, err := conn.Read(packet[:])
	check(err)
	got, mapped, err := stun.ParseResponse(packet[:n])
	check(err)
	if got != id || mapped.String() != conn.LocalAddr().String() {
		log.Fatal("STUN 事务或映射地址不一致")
	}
	fmt.Println("STUN OK")
}

// 仅信任本次 derper 生成的回环证书，收到服务器信息后客户端才算就绪。
func connect(private key.NodePrivate, roots *x509.CertPool) *derphttp.Client {
	client, err := derphttp.NewClient(private, "https://127.0.0.1:1444/derp", log.Printf, netmon.NewStatic())
	check(err)
	client.TLSConfig = &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}
	msg, err := client.Recv()
	check(err)
	if _, ok := msg.(derp.ServerInfoMessage); !ok {
		log.Fatalf("DERP 握手返回了 %T", msg)
	}
	return client
}

// 分别校验转发包的发送者与载荷。
func relay(from, to *derphttp.Client, src, dst key.NodePublic, payload string) {
	check(from.Send(dst, []byte(payload)))
	for {
		msg, err := to.Recv()
		check(err)
		if packet, ok := msg.(derp.ReceivedPacket); ok {
			if packet.Source != src || string(packet.Data) != payload {
				log.Fatal("DERP 转发内容不匹配")
			}
			return
		}
	}
}

// 使用两个一次性节点，不接触真实 tailnet。
func main() {
	waitForDERP()
	checkSTUN()
	cert, err := os.ReadFile("/tmp/127.0.0.1.crt")
	check(err)
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(cert) {
		log.Fatal("无法读取回环证书")
	}
	a, b := key.NewNode(), key.NewNode()
	left := connect(a, roots)
	defer left.Close()
	right := connect(b, roots)
	defer right.Close()
	relay(left, right, a.Public(), b.Public(), "ping")
	relay(right, left, b.Public(), a.Public(), "pong")
	fmt.Println("TLS + DERP OK")
}
