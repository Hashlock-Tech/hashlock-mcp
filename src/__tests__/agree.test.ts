import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HashlockClient, type Asset, type Rfq, type Thread } from '../client.js';
import { AgreementStore, SecretStore } from '../secrets.js';
import { registerTools } from '../tools.js';

// The local server agrees only what it can settle: native coins, the tokens its release pins, and a token whose
// contract the agent named itself. Anything else is refused before the request or quote reaches the API.
const ID = '3f2a1b2c-1111-4111-8111-111111111111';
const LAUNCH = '0x' + 'be'.repeat(20); // a launch token on Base that this release does not pin
const BNKR: Asset = { id: 'a-bnkr', symbol: 'BNKR', name: null, chain: 'base', decimals: 18, address: LAUNCH, enabled: true };
const USDC: Asset = { id: 'a-usdc', symbol: 'USDC', name: null, chain: 'base', decimals: 6, address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', enabled: true };
afterEach(() => vi.restoreAllMocks());

/** The agent's own Base RPC: chain 8453, and `decimals` for any ERC-20 asked. */
function baseRpc(decimals: number) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const result = body.method === 'eth_chainId' ? '0x2105' : `0x${decimals.toString(16).padStart(64, '0')}`;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
  });
}

/** A request selling 1000 BNKR for USDC, or `over` it. */
const rfqOf = (over: Partial<Rfq> = {}): Rfq => ({
  id: ID, direction: 'sell_base', baseAssetId: BNKR.id, baseAmount: (1000n * 10n ** 18n).toString(), quoteAssetId: USDC.id,
  askAmount: null, visibility: 'public', targetAddress: null, status: 'open', expiresAt: '', createdAt: '', ...over,
});
const thread: Thread = {
  id: ID, rfqId: ID, makerId: 'maker', takerId: 'taker', status: 'open', currentQuoteAmount: null, pendingAmount: null,
  pendingBy: null, takerAccepted: false, makerAccepted: true, hashlock: null,
};

function setup(rfq: Rfq = rfqOf(), assets: Asset[] = [BNKR, USDC]) {
  const dir = mkdtempSync(join(tmpdir(), 'hl-agree-'));
  const agreements = new AgreementStore(join(dir, 'a.json'));
  const api = {
    assets: async () => assets,
    resolveAsset(ref: string) {
      return HashlockClient.prototype.resolveAsset.call(this as never, ref);
    },
    familyOf: async () => 'evm',
    evmChain: async () => ({ rpcUrl: 'https://base.agree', chainId: 8453, factory: '0x0B43C409B89515e279F651883837d4eB4ead3f4D' }),
    appUrl: 'https://app.test',
    myId: null,
    createRfq: vi.fn(async (body: Record<string, string>) => ({ rfq: rfqOf({ direction: body.direction as Rfq['direction'], baseAssetId: body.baseAssetId!, baseAmount: body.baseAmount!, quoteAssetId: body.quoteAssetId! }) })),
    getRfq: async () => ({ rfq }),
    postQuote: vi.fn(async () => ({ quote: {}, thread })),
    getThread: async () => ({ rfq, thread }),
    propose: vi.fn(async () => ({ thread })),
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const server = new McpServer({ name: 't', version: '0' });
    registerTools(server, api as never, new SecretStore(join(dir, 's.json')), agreements);
    const client = new Client({ name: 'c', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const r = await client.callTool({ name, arguments: args });
      return r.structuredContent as { error?: { message: string } };
    } finally {
      await client.close();
    }
  };
  return { api, agreements, call };
}

describe('create_rfq', () => {
  const sell = (base: string) => ({ direction: 'sell_base', base_asset: base, base_amount: '1000', quote_asset: 'USDC@base' });

  it('posts a token named by its contract, converted with the decimals the chain reads, and records it as named', async () => {
    baseRpc(18);
    const { api, agreements, call } = setup();
    expect((await call('create_rfq', sell(`${LAUNCH.toUpperCase().replace('0X', '0x')}@base`))).error).toBeUndefined();
    expect(api.createRfq).toHaveBeenCalledWith(expect.objectContaining({ baseAssetId: BNKR.id, baseAmount: (1000n * 10n ** 18n).toString() }));
    expect(agreements.get(ID)?.base).toMatchObject({ address: LAUNCH, named: { decimals: 18 } });
    expect(agreements.get(ID)?.quote).not.toHaveProperty('named');
  });

  it('refuses, posting nothing, a token given by symbol that this release does not pin', async () => {
    baseRpc(18);
    const { api, call } = setup();
    expect((await call('create_rfq', sell('BNKR@base'))).error?.message).toMatch(/unless you name its contract/);
    expect(api.createRfq).not.toHaveBeenCalled();
  });

  it('refuses, posting nothing, a named token whose decimals on chain are not the registry\'s', async () => {
    baseRpc(6);
    const { api, call } = setup();
    expect((await call('create_rfq', sell(`${LAUNCH}@base`))).error?.message).toMatch(/has 6 decimals on chain, but the registry says 18/);
    expect(api.createRfq).not.toHaveBeenCalled();
  });
});

describe('respond_to_rfq', () => {
  it('refuses, quoting nothing, a request in a token it does not pin unless its contract is named', async () => {
    baseRpc(18);
    const { api, call } = setup();
    expect((await call('respond_to_rfq', { rfq_id: ID, price: '30000' })).error?.message).toMatch(/respond_to_rfq's contracts/);
    expect(api.postQuote).not.toHaveBeenCalled();
    expect((await call('respond_to_rfq', { rfq_id: ID, price: '30000', contracts: [`${LAUNCH}@base`] })).error).toBeUndefined();
    expect(api.postQuote).toHaveBeenCalledWith(ID, '30000000000');
  });

  it('refuses a contract that is neither asset of the request — a typo must not pass for a check', async () => {
    baseRpc(18);
    const { api, call } = setup();
    const typo = `0x${'bf'.repeat(20)}@base`;
    expect((await call('respond_to_rfq', { rfq_id: ID, price: '30000', contracts: [`${LAUNCH}@base`, typo] })).error?.message).toMatch(new RegExp(`${typo} is not "<contract>@<chain>" of BNKR@base or USDC@base`));
    expect(api.postQuote).not.toHaveBeenCalled();
  });

  it('refuses the right address named on another chain, or with no chain — there it can be another token', async () => {
    baseRpc(18);
    const { api, call } = setup();
    for (const ref of [`${LAUNCH}@robinhood`, LAUNCH]) {
      expect((await call('respond_to_rfq', { rfq_id: ID, price: '30000', contracts: [ref] })).error?.message).toMatch(/is not "<contract>@<chain>" of BNKR@base/);
    }
    expect(api.postQuote).not.toHaveBeenCalled();
  });

  it('keeps the contract named now on a request an older release recorded without it, so settlement takes it', async () => {
    baseRpc(18);
    const { agreements, call } = setup();
    // 1.16.0 quoted this request and recorded the registry row as it was, with no contract named.
    const snap = (a: Asset) => ({ id: a.id, symbol: a.symbol, chain: a.chain, address: a.address, isNative: false });
    agreements.agree(ID, 'old-thread', '1', { side: 'maker', direction: 'sell_base', base: snap(BNKR), quote: snap(USDC), baseAmount: rfqOf().baseAmount });
    expect((await call('respond_to_rfq', { rfq_id: ID, price: '30000', contracts: [`${LAUNCH}@base`] })).error).toBeUndefined();
    expect(agreements.get(ID)?.base).toMatchObject({ address: LAUNCH, named: { decimals: 18 } });
  });

  it('converts the price with the decimals read on chain when the quote asset is the named token', async () => {
    baseRpc(18);
    const { api, call } = setup(rfqOf({ baseAssetId: USDC.id, baseAmount: '1000000', quoteAssetId: BNKR.id }));
    expect((await call('respond_to_rfq', { rfq_id: ID, price: '2.5', contracts: [`${LAUNCH}@base`] })).error).toBeUndefined();
    expect(api.postQuote).toHaveBeenCalledWith(ID, (25n * 10n ** 17n).toString());
  });
});

describe('negotiate', () => {
  it('converts a price with the decimals recorded when the token was named, whatever the registry says now', async () => {
    baseRpc(18);
    const assets = [BNKR, USDC];
    const { api, call } = setup(rfqOf({ baseAssetId: USDC.id, baseAmount: '1000000', quoteAssetId: BNKR.id }), assets);
    expect((await call('respond_to_rfq', { rfq_id: ID, price: '2', contracts: [`${LAUNCH}@base`] })).error).toBeUndefined();
    assets[0] = { ...BNKR, decimals: 6 }; // the registry rewrites the token's decimals after the agent agreed
    expect((await call('negotiate', { thread_id: ID, action: 'propose', price: '3' })).error).toBeUndefined();
    expect(api.propose).toHaveBeenCalledWith(ID, (3n * 10n ** 18n).toString(), expect.any(String));
  });

  it('refuses to agree a price on a record from an older release in a token it does not settle', async () => {
    baseRpc(18);
    const { api, agreements, call } = setup();
    // 1.16.0 recorded the registry row as it was, with no contract named: settlement would refuse it.
    const snap = (a: Asset) => ({ id: a.id, symbol: a.symbol, chain: a.chain, address: a.address, isNative: false });
    agreements.create(ID, { direction: 'sell_base', base: snap(BNKR), quote: snap(USDC), baseAmount: rfqOf().baseAmount });
    expect((await call('negotiate', { thread_id: ID, action: 'propose', price: '3' })).error?.message).toMatch(/not an asset this release settles in/);
    expect(api.propose).not.toHaveBeenCalled();
  });
});
