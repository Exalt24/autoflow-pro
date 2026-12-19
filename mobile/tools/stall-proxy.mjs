// A small proxy that makes a phone see a signal drop in the middle of an answer, for trying the phone client on an emulator.
//   node tools/stall-proxy.mjs [listen port 4001] [target port 4000] [stall ms 12000]
// It forwards everything to the demo server. For a startRun request it sends the answer's headers and the first half of
// the body at once, then holds back the rest for the stall time (longer than the client's 8 second timeout).
// Point the emulator at it with: adb reverse tcp:4000 tcp:4001
import http from "node:http";

const [listenPort = 4001, targetPort = 4000, stallMs = 12000] = process.argv.slice(2).map(Number);

http
  .createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const stall = req.method === "POST" && body.toString().includes("startRun");
      const upstream = http.request({ host: "127.0.0.1", port: targetPort, path: req.url, method: req.method, headers: req.headers }, (answer) => {
        const parts = [];
        answer.on("data", (c) => parts.push(c));
        answer.on("end", () => {
          const full = Buffer.concat(parts);
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          if (!stall) return res.end(full);
          const half = Math.max(1, Math.floor(full.length / 2));
          res.write(full.subarray(0, half));
          console.log(`stalling the answer to a startRun request for ${stallMs} ms`);
          setTimeout(() => res.end(full.subarray(half)), stallMs);
        });
      });
      upstream.on("error", () => {
        res.writeHead(502);
        res.end();
      });
      upstream.end(body);
    });
  })
  .listen(listenPort, "127.0.0.1", () => console.log(`stall proxy on ${listenPort}, forwarding to ${targetPort}`));
