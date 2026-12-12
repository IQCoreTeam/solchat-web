import { expect, mock, test } from "bun:test";
import { BN, BorshAccountsCoder } from "@coral-xyz/anchor";
import { sha256 } from "@noble/hashes/sha2.js";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import sdk from "iqlabs-sdk";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { ROOT_ID_BYTES } from "../lib/iqlabs/constants";

let requestedSignature = "v1-connection-sig";

mock.module("iqlabs-sdk", () => ({
  default: {
    ...sdk,
    writer: {
      ...sdk.writer,
      requestConnection: async () => requestedSignature,
    },
  },
}));

const { requestDmConnection } = await import("../lib/friends/request-connection");
const { useFriends } = await import("../lib/friends/use-friends");
const { createRoot } = await import("react-dom/client");

const accountCoder = new BorshAccountsCoder(sdk.contract.IQ_IDL);
const programId = new PublicKey(sdk.contract.DEFAULT_ANCHOR_PROGRAM_ID);
const disc = (name) => sha256(new TextEncoder().encode(`global:${name}`)).slice(0, 8);

async function encodeConnection(partyA, partyB, status) {
  return accountCoder.encode("Connection", {
    db_root_id: Buffer.from(ROOT_ID_BYTES),
    column_names: [],
    id_col: Buffer.from("id"),
    ext_keys: [],
    name: Buffer.from("dm"),
    gate: {
      mint: SystemProgram.programId,
      amount: new BN(0),
      gate_type: 0,
    },
    party_a: partyA,
    party_b: partyB,
    status,
    requester: 0,
    blocker: 255,
    last_timestamp: new BN(0),
  });
}

test("requestDmConnection verifies v1 transactions with maxSupportedTransactionVersion 1", async () => {
  const requester = Keypair.generate().publicKey.toBase58();
  const receiver = Keypair.generate().publicKey.toBase58();
  const seenOpts = [];
  const connection = {
    getAccountInfo: async () => null,
    getTransaction: async (_sig, opts) => {
      seenOpts.push(opts);
      if ((opts?.maxSupportedTransactionVersion ?? 0) < 1) {
        throw new Error("Transaction version (1) is not supported by the requesting client");
      }
      return { version: 1, meta: { err: null, logMessages: [] } };
    },
  };

  const result = await requestDmConnection(
    connection,
    {},
    ROOT_ID_BYTES,
    requester,
    receiver,
  );

  expect(result.signature).toBe(requestedSignature);
  expect(result.alreadyExists).toBe(false);
  expect(seenOpts).toEqual([{ maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);

  const revertedConnection = {
    ...connection,
    getTransaction: async (_sig, opts) => {
      expect(opts).toEqual({ maxSupportedTransactionVersion: 1, commitment: "confirmed" });
      return {
        version: 1,
        meta: {
          err: { InstructionError: [0, { Custom: 1 }] },
          logMessages: ["Transfer: insufficient lamports 0, need 2000000"],
        },
      };
    },
  };

  await expect(
    requestDmConnection(revertedConnection, {}, ROOT_ID_BYTES, requester, receiver),
  ).rejects.toThrow(/Insufficient SOL balance/);
});

test("useFriends discovers connection PDAs from both request_connection (idx 3) and manage_connection (idx 1)", async () => {
  const me = Keypair.generate().publicKey;
  const peerReq = Keypair.generate().publicKey;
  const peerManage = Keypair.generate().publicKey;
  const dbRoot = sdk.contract.getDbRootPda(ROOT_ID_BYTES);
  const reqConnPda = Keypair.generate().publicKey;
  const manageConnPda = Keypair.generate().publicKey;
  const dummy = Keypair.generate().publicKey;

  const accountData = new Map([
    [reqConnPda.toBase58(), { data: await encodeConnection(me, peerReq, sdk.contract.CONNECTION_STATUS_PENDING) }],
    [manageConnPda.toBase58(), { data: await encodeConnection(me, peerManage, sdk.contract.CONNECTION_STATUS_APPROVED) }],
  ]);

  const txBySig = new Map([
    [
      "sig-request",
      {
        transaction: {
          message: {
            getAccountKeys: () => ({
              get: (idx) => [dummy, me, dbRoot, reqConnPda, programId][idx],
            }),
            compiledInstructions: [
              {
                programIdIndex: 4,
                accountKeyIndexes: [0, 1, 2, 3],
                data: disc("request_connection"),
              },
            ],
          },
        },
      },
    ],
    [
      "sig-manage",
      {
        transaction: {
          message: {
            getAccountKeys: () => ({
              get: (idx) => [dbRoot, manageConnPda, me, programId][idx],
            }),
            compiledInstructions: [
              {
                programIdIndex: 3,
                // manage_connection has 3 accounts: [0:db_root, 1:connection_table, 2:signer]
                accountKeyIndexes: [0, 1, 2],
                data: disc("manage_connection"),
              },
            ],
          },
        },
      },
    ],
  ]);

  const seenTxOpts = [];
  const readConnection = {
    getSignaturesForAddress: async () => [
      { signature: "sig-manage", blockTime: 200 },
      { signature: "sig-request", blockTime: 100 },
    ],
    getTransaction: async (sig, opts) => {
      seenTxOpts.push(opts);
      return txBySig.get(sig) ?? null;
    },
    getAccountInfo: async (pubkey) => accountData.get(pubkey.toBase58()) ?? null,
  };

  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  let latest;
  function Harness() {
    latest = useFriends({ userAddress: me.toBase58(), readConnection });
    return null;
  }

  const root = createRoot(document.getElementById("root"));
  await act(async () => {
    root.render(React.createElement(Harness));
  });
  await act(async () => {
    await Promise.resolve();
  });

  expect(latest.error).toBeNull();
  expect(latest.friends.map((f) => [f.address, f.status, f.tableAddress])).toEqual([
    [peerManage.toBase58(), "approved", manageConnPda.toBase58()],
    [peerReq.toBase58(), "pending", reqConnPda.toBase58()],
  ]);
  expect(seenTxOpts).toEqual([
    { maxSupportedTransactionVersion: 1 },
    { maxSupportedTransactionVersion: 1 },
  ]);

  await act(async () => {
    root.unmount();
  });
});
