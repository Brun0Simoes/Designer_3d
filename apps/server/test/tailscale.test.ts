import test from "node:test";
import assert from "node:assert/strict";
import { findServeProxy } from "../src/tailscale.js";

test("findServeProxy returns root proxy target when available", () => {
  const proxy = findServeProxy({
    Web: {
      "https://example.ts.net": {
        Handlers: {
          "/": {
            Proxy: "http://127.0.0.1:8000"
          }
        }
      }
    }
  });

  assert.equal(proxy, "http://127.0.0.1:8000");
});
