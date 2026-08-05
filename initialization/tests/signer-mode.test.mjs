import assert from "node:assert/strict";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { castSend } from "../lib/signer-mode.mjs";
import { ledgerEvmBackend } from "../../shared-resources/lib/ledger-evm-signer.mjs";

test("Ledger backend defaults to the Core-style direct signer", () => {
  assert.equal(ledgerEvmBackend({}), "core");
  assert.equal(ledgerEvmBackend({ EVM_LEDGER_BACKEND: "cast" }), "cast");
});

test("Ledger create transactions place cast options before --create bytecode", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "cast-send-"));
  const mockCast = join(projectRoot, "cast-mock.mjs");
  await writeFile(
    mockCast,
    [
      "#!/usr/bin/env node",
      "console.log(JSON.stringify(process.argv.slice(2)));",
      "console.log('0x' + '1'.repeat(64));",
      "",
    ].join("\n"),
  );
  await chmod(mockCast, 0o755);

  const result = await castSend({
    env: {
      CAST_BINARY: mockCast,
      EVM_LEDGER_BACKEND: "cast",
      LEDGER_EVM_ADDRESS: "0x571f2A441237551015f4f147697D37DeCdB1aE30",
    },
    rpcUrl: "https://example.invalid/rpc",
    chainId: 98133,
    from: "0x571f2A441237551015f4f147697D37DeCdB1aE30",
    calldata: "0x6000",
    create: true,
    gasLimit: "2297314",
  });

  const castArgs = JSON.parse(result.stdout.split("\n")[0]);

  assert.equal(result.hash, `0x${"1".repeat(64)}`);
  assert.equal(castArgs[0], "send");
  assert.ok(castArgs.indexOf("--rpc-url") < castArgs.indexOf("--create"));
  assert.ok(castArgs.indexOf("--chain") < castArgs.indexOf("--create"));
  assert.ok(castArgs.indexOf("--ledger") < castArgs.indexOf("--create"));
  assert.ok(castArgs.indexOf("--gas-limit") < castArgs.indexOf("--create"));
  assert.deepEqual(castArgs.slice(-2), ["--create", "0x6000"]);
});
