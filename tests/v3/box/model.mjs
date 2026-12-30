// A stand-in for the model's API on 127.0.0.1:9911: node model.mjs <file> <answer>. It writes each
// request's messages to the file, a line each, and answers every one with the same words.
import fs from "node:fs";
import http from "node:http";

const [, , file, text] = process.argv;
const json = { "content-type": "application/json" };
http
  .createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (!/^\/v1\/messages(\?|$)/.test(request.url)) return response.writeHead(200, json).end("{}");
    const { model, messages, stream } = JSON.parse(body);
    fs.appendFileSync(file, `${JSON.stringify(messages)}\n`);
    const usage = { input_tokens: 1, output_tokens: 1 };
    const message = { id: "msg_1", type: "message", role: "assistant", model, usage };
    const ended = { stop_reason: "end_turn", stop_sequence: null };
    if (!stream)
      return response
        .writeHead(200, json)
        .end(JSON.stringify({ ...message, content: [{ type: "text", text }], ...ended }));
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const [type, data] of [
      ["message_start", { message: { ...message, content: [], stop_reason: null } }],
      ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { index: 0, delta: { type: "text_delta", text } }],
      ["content_block_stop", { index: 0 }],
      ["message_delta", { delta: ended, usage }],
      ["message_stop", {}],
    ])
      response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    response.end();
  })
  .listen(9911, "127.0.0.1");
