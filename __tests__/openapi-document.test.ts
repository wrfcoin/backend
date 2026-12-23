/**
 * A strict YAML reader refuses a file with the same key twice, and a lenient one silently keeps only the last entry.
 */
import { readFileSync } from "node:fs";
import { expect, test } from "@jest/globals";
import { parseDocument } from "yaml";

const document = parseDocument(
  readFileSync("api/documentation/openapi.yaml", "utf8"),
  { uniqueKeys: true },
);

test("the API description can be read and has no key twice", () => {
  expect(
    document.errors.map((e) => `${e.code} at line ${e.linePos?.[0].line}`),
  ).toEqual([]);
});

test("the wallet check asks for the fields the route reads", () => {
  const route = readFileSync(
    "server/routes/wallet-auth-legacy-routes.js",
    "utf8",
  );
  expect(route).toContain("const { address, signature, message } = req.body;");
  const body = [
    "paths",
    "/api/wallet-auth/verify",
    "post",
    "requestBody",
    "content",
    "application/json",
    "schema",
    "required",
  ];
  expect((document.getIn(body) as { toJSON(): string[] }).toJSON()).toEqual([
    "address",
    "signature",
    "message",
  ]);
});
