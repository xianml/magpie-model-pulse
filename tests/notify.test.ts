import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readGatewayNotifyChannels, sendChannelNotification } from "../src/server/notify.ts";

describe("Notify channels and gateway-notify reuse", () => {
  test("reads usable channels from Magpie plugins.json gateway-notify options", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pulse-notify-"));
    try {
      await writeFile(
        join(dir, "plugins.json"),
        JSON.stringify({
          plugins: [
            {
              spec: "@magpie-community/gateway-notify@latest",
              options: {
                channels: [
                  { type: "feishu", webhook: "https://open.feishu.cn/open-apis/bot/v2/hook/abc", secret: "sec123" },
                  { type: "ntfy", topic: "" }, // incomplete -> ignored
                  { type: "wecom", webhook: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k", off: true }, // off -> ignored
                ],
              },
            },
          ],
        }),
      );
      const reused = await readGatewayNotifyChannels(dir);
      expect(reused.length).toBe(1);
      expect(reused[0].type).toBe("feishu");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("signs Feishu payload when secret is configured", async () => {
    let capturedBody: Record<string, unknown> = {};
    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }) as typeof fetch;

    const res = await sendChannelNotification(
      { type: "feishu", webhook: "https://example.invalid/hook", secret: "my-secret" },
      { title: "Alert", body: "Score dropped" },
      mockFetch,
    );
    expect(res.ok).toBe(true);
    expect(typeof capturedBody.timestamp).toBe("string");
    expect(typeof capturedBody.sign).toBe("string");
  });
});
