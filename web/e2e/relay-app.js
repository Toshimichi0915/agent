const { createHash } = require("node:crypto")
const { createServer } = require("node:http")

const PART = 1_000_000
let finish = () => {}

createServer(async (request, response) => {
  if (request.url === "/export") {
    response.writeHead(200, { "content-disposition": "attachment; filename=export.txt", "content-length": 2 * PART })
    response.write("a".repeat(PART))
    finish = () => response.end("b".repeat(PART))
    return
  }
  if (request.url === "/finish") finish()
  let body = ""
  for await (const chunk of request) body += chunk
  const { method, url, headers } = request
  response.setHeader("content-type", "text/html; charset=utf-8")
  response.end(`<h1>Hello from ${process.env.NAME}</h1><pre>${JSON.stringify({ method, url, headers, body })}</pre>`)
})
  .on("upgrade", ({ headers }, socket) => {
    const accept = createHash("sha1").update(`${headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    const text = Buffer.from(`Hello from ${process.env.NAME}`)
    socket.end(Buffer.concat([Buffer.from([0x81, text.length]), text, Buffer.from([0x88, 0])]))
  })
  .listen(Number(process.env.PORT))
