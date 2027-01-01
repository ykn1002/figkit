import { describe, expect, it } from "vitest";
import { mimeType } from "../src/tools/browser";

describe("file server MIME types", () => {
  it("serves ES modules as JavaScript, and unknown files as bytes", () => {
    expect(mimeType("app.mjs")).toBe("text/javascript");
    expect(mimeType("app.js")).toBe("text/javascript");
    expect(mimeType("style.css")).toBe("text/css");
    expect(mimeType("app.mjs.map")).toBe("application/json");
    expect(mimeType("data.wasm")).toBe("application/wasm");
    expect(mimeType("photo.png")).toBe("image/png");
    expect(mimeType("file.unknown")).toBe("application/octet-stream");
  });
});
