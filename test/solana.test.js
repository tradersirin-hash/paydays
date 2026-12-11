import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { b58decode, b58encode, base64ToBytes, decodeStakePool, parseAddress, parseStakeAccount, poolRates, stakeState } from "../public/lib/solana.js";

test("base58 round-trips addresses and keeps leading zeros", () => {
  const a = "Stake11111111111111111111111111111111111111";
  assert.equal(b58encode(b58decode(a)), a);
  assert.equal(b58decode("11111111111111111111111111111111").length, 32);
  assert.equal(b58encode(new Uint8Array(32)), "11111111111111111111111111111111");
});

test("parseAddress accepts a Solana address with spaces around it and rejects anything else", () => {
  assert.equal(parseAddress("  7tH9W4SvVXxWfGUD41sGMAwuFbXdUMfsFkvvHrTxVZ4f \n"), "7tH9W4SvVXxWfGUD41sGMAwuFbXdUMfsFkvvHrTxVZ4f");
  assert.equal(parseAddress("0x52908400098527886E0F7030069857D2E4169EE7"), null);
  assert.equal(parseAddress("hello"), null);
  assert.equal(parseAddress(""), null);
});

test("decodeStakePool reads a real SPL stake pool account (Jito, saved from mainnet)", () => {
  const fx = JSON.parse(readFileSync(new URL("./fixtures/jito-stake-pool.json", import.meta.url), "utf8"));
  const p = decodeStakePool(base64ToBytes(fx.data));
  assert.equal(p.mint, "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn");
  assert.equal(p.solWithdrawalFee, 0.001);
  assert.equal(p.stakeWithdrawalFee, 0.001);
  assert.equal(p.epochFee, 0.04);
  const { rate, prevRate } = poolRates(p);
  assert.ok(rate > 1 && rate < 2, `rate ${rate}`);
  assert.ok(prevRate > 1 && prevRate <= rate, `prevRate ${prevRate}`);
  assert.throws(() => decodeStakePool(new Uint8Array(10)));
});

test("parseStakeAccount and stakeState follow the delegation epochs", () => {
  const account = {
    owner: "Stake11111111111111111111111111111111111111",
    lamports: 5e9,
    data: {
      parsed: {
        type: "delegated",
        info: {
          meta: { rentExemptReserve: "2282880", authorized: { staker: "S1", withdrawer: "W1" } },
          stake: { delegation: { voter: "V1", stake: "4997717120", activationEpoch: "900", deactivationEpoch: "18446744073709551615" } },
        },
      },
    },
  };
  const s = parseStakeAccount("X", account);
  assert.equal(s.activationEpoch, 900);
  assert.equal(s.deactivationEpoch, null);
  assert.equal(stakeState(s, 900), "activating");
  assert.equal(stakeState(s, 901), "active");
  assert.equal(stakeState({ ...s, deactivationEpoch: 950 }, 950), "deactivating");
  assert.equal(stakeState({ ...s, deactivationEpoch: 950 }, 951), "inactive");
});
