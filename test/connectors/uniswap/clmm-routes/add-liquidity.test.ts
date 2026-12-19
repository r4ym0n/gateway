import { Contract } from '@ethersproject/contracts';
import { FeeAmount, Pool } from '@uniswap/v3-sdk';
import { Token } from '@uniswap/sdk-core';
import { BigNumber, utils } from 'ethers';
import JSBI from 'jsbi';

import { Ethereum } from '../../../../src/chains/ethereum/ethereum';
import { addLiquidity } from '../../../../src/connectors/uniswap/clmm-routes/addLiquidity';
import { Uniswap } from '../../../../src/connectors/uniswap/uniswap';
import { TransactionStatus } from '../../../../src/schemas/chain-schema';

jest.mock('../../../../src/chains/ethereum/ethereum');
jest.mock('../../../../src/connectors/uniswap/uniswap');
jest.mock('@ethersproject/contracts', () => {
  const actual = jest.requireActual('@ethersproject/contracts');
  return { ...actual, Contract: jest.fn() };
});

// Same defect as the PancakeSwap route, same fix: token0 is base and token1 is quote,
// so the base amount must land in token0 even when token0 is not WETH. The position here
// spans a range above the current tick, so only token0 is required and the assertion is
// unambiguous about which side received the base amount.

const BASE = new Token(1, '0x00000000000000000000000000000000000000b1', 18, 'BASE');
const QUOTE = new Token(1, '0x00000000000000000000000000000000000000a1', 18, 'QUOTE');
const WALLET = '0x0000000000000000000000000000000000000001';
const NFT = '123';
const TX_HASH = '0x' + 'cd'.repeat(32);
const FEE = FeeAmount.LOW;
const TICK_SPACING = 10;

let multicall: jest.Mock;

// A real pool at price 1, tick 0. The tick data provider is not consulted while
// computing the mint amounts (Position.fromAmounts and addCallParameters read price and
// tick fields only), so a stub is enough here.
const pool = new Pool(
  BASE,
  QUOTE,
  FEE,
  JSBI.BigInt('79228162514264337593543950336'),
  JSBI.BigInt('1000000000000000000'),
  0,
  {
    getTick: jest.fn(),
    nextInitializedTickWithinOneWord: jest.fn(),
  } as any,
);

const prime = (tickLower = 6000, tickUpper = 12000) => {
  (Uniswap.getInstance as jest.Mock).mockResolvedValue({
    getToken: jest.fn(async (address: string) => (address === BASE.address ? BASE : QUOTE)),
    getV3Pool: jest.fn().mockResolvedValue(pool),
  });

  (Ethereum.getInstance as jest.Mock).mockResolvedValue({
    provider: {},
    getWallet: jest.fn().mockResolvedValue({ address: WALLET }),
    getContract: jest.fn(() => ({})),
    getERC20Allowance: jest.fn().mockResolvedValue({ value: utils.parseUnits('1000000', 18).toString() }),
    prepareGasOptions: jest.fn().mockResolvedValue({}),
    handleTransactionConfirmation: jest.fn().mockResolvedValue({ confirmed: true, signature: TX_HASH, fee: 0.00001 }),
  });

  multicall = jest.fn().mockResolvedValue({ hash: TX_HASH });
  (Contract as unknown as jest.Mock).mockImplementation(() => ({
    positions: jest.fn().mockResolvedValue({
      token0: BASE.address,
      token1: QUOTE.address,
      fee: FEE,
      tickLower,
      tickUpper,
    }),
    multicall,
  }));
};

const decodeIncrease = (calldata: string) => {
  const iface = new utils.Interface([
    'function increaseLiquidity((uint256 tokenId, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, uint256 deadline) params) payable returns (uint128 liquidity, uint256 amount0, uint256 amount1)',
  ]);
  const [params] = iface.decodeFunctionData('increaseLiquidity', calldata);
  return params;
};

describe('uniswap clmm add-liquidity base/quote mapping', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('deposits the base amount as token0 even when token0 is not WETH', async () => {
    prime(6000, 12000);

    const result = await addLiquidity('mainnet', WALLET, NFT, 9.5, 0, 0.5);

    expect(result.status).toBe(TransactionStatus.CONFIRMED);
    const increase = decodeIncrease(multicall.mock.calls[0][0][0]);
    expect(increase.tokenId.toString()).toBe(NFT);
    expect(increase.amount0Desired.toString()).toBe(utils.parseUnits('9.5', 18).toString());
    expect(increase.amount1Desired.toString()).toBe('0');
    expect(result.data?.baseTokenAmountAdded).toBe(9.5);
    expect(result.data?.quoteTokenAmountAdded).toBe(0);
  });

  it('deposits the quote amount as token1', async () => {
    // A range below the current tick takes only token1.
    prime(-12000, -6000);

    const result = await addLiquidity('mainnet', WALLET, NFT, 0, 21.25, 0.5);

    const increase = decodeIncrease(multicall.mock.calls[0][0][0]);
    expect(increase.amount0Desired.toString()).toBe('0');
    expect(increase.amount1Desired.toString()).toBe(utils.parseUnits('21.25', 18).toString());
    expect(result.data?.baseTokenAmountAdded).toBe(0);
    expect(result.data?.quoteTokenAmountAdded).toBe(21.25);
  });

  it('sends at least what was asked for on the side being added', async () => {
    prime(6000, 12000);

    await addLiquidity('mainnet', WALLET, NFT, 9.5, 0, 0.5);

    const increase = decodeIncrease(multicall.mock.calls[0][0][0]);
    expect(BigNumber.from(increase.amount0Desired).gte(BigNumber.from(increase.amount0Min))).toBe(true);
    expect(BigNumber.from(increase.amount1Desired).gte(BigNumber.from(increase.amount1Min))).toBe(true);
    expect(increase.deadline.gt(0)).toBe(true);
  });
});
