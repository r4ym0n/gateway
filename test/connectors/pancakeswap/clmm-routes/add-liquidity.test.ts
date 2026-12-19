import { Contract } from '@ethersproject/contracts';
import { FeeAmount, Pool } from '@pancakeswap/v3-sdk';
import { Token } from '@pancakeswap/sdk';
import { BigNumber, utils } from 'ethers';

import { Ethereum } from '../../../../src/chains/ethereum/ethereum';
import { addLiquidity } from '../../../../src/connectors/pancakeswap/clmm-routes/addLiquidity';
import { Pancakeswap } from '../../../../src/connectors/pancakeswap/pancakeswap';
import { TransactionStatus } from '../../../../src/schemas/chain-schema';
import { PancakeswapV3TickDataProvider } from '../../../../src/connectors/pancakeswap/pancakeswap.tick-provider';

jest.mock('../../../../src/chains/ethereum/ethereum');
jest.mock('../../../../src/connectors/pancakeswap/pancakeswap');
jest.mock('@ethersproject/contracts', () => {
  const actual = jest.requireActual('@ethersproject/contracts');
  return { ...actual, Contract: jest.fn() };
});

// Adding to a CLMM position takes a base amount and a quote amount. The base amount must
// reach token0 of the position: pool-info, open-position, position-info and the swap
// routes all name token0 the base. This route used to infer the base side with
// `token0.symbol === 'WETH' ? token0 : token1`, so for every pair whose token0 was not
// WETH — i.e. every token pair on BSC — the base amount was deposited as the quote side.
// Here token0 is the non-WETH base token, which is the case that was broken.

const BASE = new Token(56, '0x00000000000000000000000000000000000000b1', 18, 'EWJB');
const QUOTE = new Token(56, '0x00000000000000000000000000000000000000a1', 18, 'USDT');
const WALLET = '0x0000000000000000000000000000000000000001';
const NFT = '123';
const TX_HASH = '0x' + 'cd'.repeat(32);
const FEE = FeeAmount.LOW;
const TICK_SPACING = 10;

let multicall: jest.Mock;

// A position wholly below the current tick (0) takes only token0; one wholly above takes
// only token1. That lets each test ask for one side alone, which is exactly the input
// that the old base-side heuristic moved to the wrong token.
const prime = (tickLower = -12000, tickUpper = -6000) => {
  const pool = new Pool(
    BASE,
    QUOTE,
    FEE,
    '79228162514264337593543950336',
    '1000000000000000000',
    0,
    new PancakeswapV3TickDataProvider({
      tickBitmap: jest.fn().mockResolvedValue(0n),
      ticks: jest.fn().mockResolvedValue({ liquidityNet: 0n, liquidityGross: 0n }),
    }),
  );

  (Pancakeswap.getInstance as jest.Mock).mockResolvedValue({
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
    // The position manager, read once for the position and once for the signer.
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

// `increaseLiquidity` is what NonfungiblePositionManager.addCallParameters builds for an
// existing tokenId; its tuple is (tokenId, amount0Desired, amount1Desired, amount0Min,
// amount1Min, deadline).
const decodeIncrease = (calldata: string) => {
  const iface = new utils.Interface([
    'function increaseLiquidity((uint256 tokenId, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, uint256 deadline) params) payable returns (uint128 liquidity, uint256 amount0, uint256 amount1)',
  ]);
  const [params] = iface.decodeFunctionData('increaseLiquidity', calldata);
  return params;
};

describe('pancakeswap clmm add-liquidity base/quote mapping', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('deposits the base amount as token0 even when token0 is not WETH', async () => {
    // A range above the current tick (0) takes only token0.
    prime(6000, 12000);
    const baseAmount = 9.5;

    const result = await addLiquidity('bsc', WALLET, NFT, baseAmount, 0, 0.5);

    expect(result.status).toBe(TransactionStatus.CONFIRMED);
    const increase = decodeIncrease(multicall.mock.calls[0][0][0]);
    expect(increase.tokenId.toString()).toBe(NFT);
    // Base in token0, and only token0: the base amount is 9.5, the quote amount is 0.
    expect(increase.amount0Desired.toString()).toBe(utils.parseUnits('9.5', 18).toString());
    expect(increase.amount1Desired.toString()).toBe('0');
    expect(result.data?.baseTokenAmountAdded).toBe(9.5);
    expect(result.data?.quoteTokenAmountAdded).toBe(0);
  });

  it('deposits the quote amount as token1', async () => {
    // A range below the current tick (0) takes only token1.
    prime(-12000, -6000);

    const result = await addLiquidity('bsc', WALLET, NFT, 0, 21.25, 0.5);

    const increase = decodeIncrease(multicall.mock.calls[0][0][0]);
    expect(increase.amount0Desired.toString()).toBe('0');
    expect(increase.amount1Desired.toString()).toBe(utils.parseUnits('21.25', 18).toString());
    expect(result.data?.baseTokenAmountAdded).toBe(0);
    expect(result.data?.quoteTokenAmountAdded).toBe(21.25);
  });

  it('sends at least what was asked for on the side being added', async () => {
    prime(6000, 12000);

    await addLiquidity('bsc', WALLET, NFT, 9.5, 0, 0.5);

    const increase = decodeIncrease(multicall.mock.calls[0][0][0]);
    expect(BigNumber.from(increase.amount0Desired).gte(BigNumber.from(increase.amount0Min))).toBe(true);
    expect(BigNumber.from(increase.amount1Desired).gte(BigNumber.from(increase.amount1Min))).toBe(true);
    expect(increase.deadline.gt(0)).toBe(true);
  });
});
