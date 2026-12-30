import { describe, it, expect } from "vitest";
import { redactActivityDetails } from "../activity-redact.js";

const S = "example-secret";

describe("redactActivityDetails", () => {
  it.each([
    [{ password: S }],
    [{ "user.newPassword": S }],
    [{ api_key: S, "site.apiSecretKey": S }],
    [{ accessToken: S }],
    [{ udf3: S, "device.udf12": S, "udf.value": S, "udf.oldValue": S }],
    [{ udf: { udf3: S } }],
    [{ name: "AdminPassword", value: S }],
    [{ "variable.name": "ApiKey", "variable.value": S }],
    [{ "udf.name": "udf3", "udf.newValue": S }],
    [{ variables: [{ name: "Token", value: S }] }],
    [{ "job.variables": JSON.stringify([{ name: "Token", value: S }]) }],
    [{ body: JSON.stringify({ nested: JSON.stringify({ password: S }) }) }],
    [{ command: `install.exe /quiet password=${S}` }],
    [{ command: `run -AdminPassword ${S}` }],
    [{ note: `udf3: ${S} with spaces` }],
    [{ password: { old: S, new: S } }],
  ])("hides %j", (details) => {
    const out = JSON.stringify(redactActivityDetails(details));
    expect(out).not.toContain(S);
    expect(out).toContain("[hidden]");
  });

  it("hides values in text that is not JSON, or is cut short", () => {
    expect(redactActivityDetails(`{"password":"${S}`)).not.toContain(S);
    expect(redactActivityDetails(`{"a":1,"udf3":"${S}", broken`)).not.toContain(S);
  });

  it.each([
    ["a PEM key", `privateKey=-----BEGIN PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n\n${S}\n-----END PRIVATE KEY-----`],
    ["a PEM key cut short", `private key: -----BEGIN PRIVATE KEY-----\r\nabc=\r\n${S}`],
    ["a value on the next line", `Password:\n  ${S}`],
    ["a quoted value over two lines", `password="first\n${S}"`],
    ["an escaped single quote", `password='pa\\'${S}'`],
    ["a doubled single quote", `password='pa''${S}'`],
    ["a doubled double quote", `password="pa""${S}"`],
    ["text joined to a quoted value", `password='pa'${S}`],
  ])("hides all of %s in text", (_what, note) => {
    const out = JSON.stringify(redactActivityDetails({ note }));
    expect(out).not.toContain(S);
    expect(out).toContain("[hidden]");
  });

  it("keeps the text after a value quoted on one line", () => {
    expect(redactActivityDetails(`password='${S}', site=Example\nresult: ok`)).toBe("password=[hidden], site=Example\nresult: ok");
  });

  it("keeps everything else, including which field changed", () => {
    const details = {
      "job.name": "Password reset check",
      "device.hostname": "WS-01",
      "udf.name": "udf3",
      "udf.number": 3,
      name: "Example",
      value: "visible",
      passwordReset: true,
      password: "",
      count: 4,
    };
    expect(redactActivityDetails(details)).toEqual(details);
  });

  it("does not change its input", () => {
    const details = { password: S };
    redactActivityDetails(details);
    expect(details.password).toBe(S);
  });
});
