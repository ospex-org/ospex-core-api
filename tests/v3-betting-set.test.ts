import { readFileSync } from 'node:fs';
import { keccak256, toUtf8Bytes } from 'ethers';
import { describe, expect, it } from 'vitest';
import { BETTING_SET, ORDER_TYPES, marketOfScorer, orderHash } from '../src/lib/bettingSet.js';
import type { OrderFields } from '../src/v3/wire.js';

interface Vector {
  name: string;
  order: OrderFields;
  getOrderHash: string;
}

const vectors: { orders: Vector[]; contract: { block: { number: string; hash: string }; orderTypehash: string } } = JSON.parse(
  readFileSync(new URL('./fixtures/v3/orders.json', import.meta.url), 'utf8'),
);

const CONTRACT_TYPE =
  'OspexOrder(address account,uint256 gameId,address scorer,int32 lineTicks,uint8 positionType,uint16 oddsTick,uint256 riskAmount,uint256 nonce,uint256 expiry,uint256 minFill)';

describe('the order hash, against the matching contract read at block 98480216', () => {
  it('reads the vectors at the block they were taken at', () => {
    expect(vectors.contract.block).toEqual({
      number: '98480216',
      hash: '0x405909b12a6efd7d799e6a4a3528ac2e367d79ae084fe8f74deff3bf5227566b',
      time: '1796425814',
    });
    expect(vectors.orders).toHaveLength(12);
  });

  it('types the ten fields as the contract\'s ORDER_TYPEHASH does', () => {
    const typeString = `OspexOrder(${ORDER_TYPES.OspexOrder.map((f) => `${f.type} ${f.name}`).join(',')})`;
    expect(typeString).toBe(CONTRACT_TYPE);
    expect(keccak256(toUtf8Bytes(typeString))).toBe(vectors.contract.orderTypehash);
    expect(vectors.contract.orderTypehash).toBe('0x9f84ebcb32dbe12642da2b9008bc0ec2e6332472ec69f27f13e8abebbb92934c');
  });

  for (const vector of vectors.orders) {
    it(`hashes ${vector.name} as getOrderHash does`, () => {
      expect(orderHash(vector.order)).toBe(vector.getOrderHash);
    });
  }

  it('hashes the example maker quote to the contract\'s literal', () => {
    const maker = vectors.orders[0];
    expect(maker?.name).toBe('maker-470-moneyline-hawks-227');
    expect(maker === undefined ? '' : orderHash(maker.order)).toBe(
      '0xca8b28989738562d503cad5abf6322c632709e93919f4d49dc5f438666e6ff3b',
    );
  });
});

describe('the scorers', () => {
  it('names each scorer\'s market in any letter case, and nothing outside the set', () => {
    expect(marketOfScorer(BETTING_SET.moneylineScorer.toLowerCase())).toBe('moneyline');
    expect(marketOfScorer(BETTING_SET.spreadScorer.toUpperCase().replace('0X', '0x'))).toBe('spread');
    expect(marketOfScorer(BETTING_SET.totalScorer)).toBe('total');
    expect(marketOfScorer(BETTING_SET.matching)).toBeNull();
  });
});
