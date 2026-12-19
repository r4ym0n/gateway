import { Price, Token } from '@pancakeswap/swap-sdk-core';
import { BigNumber, utils } from 'ethers';

import { Ethereum } from '../../../../src/chains/ethereum/ethereum';
import { executeClmmSwap } from '../../../../src/connectors/pancakeswap/clmm-routes/executeSwap';
import {
  getPancakeswapClmmQuote,
  resolveCounterToken,
} from '../../../../src/connectors/pancakeswap/clmm-routes/quoteSwap';
import { Pancakeswap } from '../../../../src/connectors/pancakeswap/pancakeswap';
import { ISwapRouter02ABI } from '../../../../src/connectors/pancakeswap/pancakeswap.contracts';

jest.mock('../../../../src/chains/ethereum/ethereum');
jest.mock('../../../../src/chains/ethereum/ethereum-ledger');
jest.mock('../../../../src/connectors/pancakeswap/pancakeswap');
jest.mock('../../../../src/connectors/pancakeswap/clmm-routes/quoteSwap');
jest.mock('ethers', () => {
  const actual = jest.requireActual('ethers');
  return { ...actual, Contract: jest.fn() };
});

// Issue #713: a PancakeSwap CLMM swap failed before it was sent, with
// "Cannot convert 999429662315995114 to a BigInt". The route encoded the quote's execution
// price with the Uniswap SDK's JSBI encoder, but a PancakeSwap Price holds native bigints.
// The values below are the WBNB/USDT pool and the numerator from the issue.

const POOL = '0x172fcD41E0913e95784454622d1c3724f546f849';
const WALLET = '0x628010E5B0c4dC04CAF498312486841630f8b567';
const TX_HASH = '0x' + 'ab'.repeat(32);
const WBNB = new Token(56, '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c', 18, 'WBNB');
const USDT = new Token(56, '0x55d398326f99059fF775485246999027B3197955', 18, 'USDT');

const RAW_IN = utils.parseUnits('0.00127146709074549', 18).toString();
const RAW_OUT = '999429662315995114';

let router: { exactInputSingle: jest.Mock; exactOutputSingle: jest.Mock };

const primeMocks = () => {
  (Pancakeswap.getInstance as jest.Mock).mockResolvedValue({});
  (resolveCounterToken as jest.Mock).mockResolvedValue('USDT');
  (getPancakeswapClmmQuote as jest.Mock).mockResolvedValue({
    quote: {
      inputToken: { address: WBNB.address, symbol: 'WBNB', decimals: 18 },
      outputToken: { address: USDT.address, symbol: 'USDT', decimals: 18 },
      feeTier: 100,
      // A real PancakeSwap SDK price: its numerator and denominator are native bigints.
      trade: { executionPrice: new Price(WBNB, USDT, BigInt(RAW_IN), BigInt(RAW_OUT)) },
      estimatedAmountIn: 0.00127146709074549,
      estimatedAmountOut: 0.9994296623159951,
      rawAmountIn: RAW_IN,
      rawAmountOut: RAW_OUT,
      rawMinAmountOut: '994432514004415138',
      rawMaxAmountIn: '1277824426529221',
    },
  });

  router = {
    exactInputSingle: jest.fn().mockResolvedValue({ hash: TX_HASH }),
    exactOutputSingle: jest.fn().mockResolvedValue({ hash: TX_HASH }),
  };
  const { Contract } = require('ethers');
  (Contract as jest.Mock).mockImplementation(() => router);

  (Ethereum.getInstance as jest.Mock).mockResolvedValue({
    init: jest.fn().mockResolvedValue(undefined),
    provider: {},
    isHardwareWallet: jest.fn().mockResolvedValue(false),
    getWallet: jest.fn().mockResolvedValue({ address: WALLET }),
    getContract: jest.fn(() => ({
      allowance: jest.fn().mockResolvedValue(utils.parseUnits('1000', 18)),
    })),
    prepareGasOptions: jest.fn().mockResolvedValue({}),
    handleTransactionConfirmation: jest.fn().mockResolvedValue({
      confirmed: true,
      signature: TX_HASH,
      fee: 0.00001,
      receipt: { gasUsed: BigNumber.from(120000), logs: [] },
    }),
  });
};

describe('pancakeswap clmm execute-swap', () => {
  const nowSeconds = () => Math.floor(Date.now() / 1000);

  const primeBuyQuote = () => {
    // #777 reported `amount = 9.5, side = BUY` and expected to spend 9.5 USDT. That
    // expectation is the opposite of the shared convention: every connector defines
    // `amount` as a base-token quantity and implements BUY as an exact output of the
    // base token, paid in the quote token (PancakeSwap/Uniswap CLMM, Raydium, Orca,
    // Meteora). So a BUY of 9.5 EWJB is tokenIn = quote (USDT), tokenOut = base (EWJB),
    // amountOut = 9.5 EWJB, amountInMax ~ 837 USDT. The failure in the issue was the
    // missing `deadline` in the exactOutputSingle struct, not the direction.
    (getPancakeswapClmmQuote as jest.Mock).mockResolvedValue({
      quote: {
        inputToken: { address: USDT.address, symbol: 'USDT', decimals: 18 },
        outputToken: { address: WBNB.address, symbol: 'WBNB', decimals: 18 },
        feeTier: 100,
        trade: { executionPrice: new Price(USDT, WBNB, BigInt(utils.parseUnits('832.9', 18).toString()), BigInt(utils.parseUnits('9.5', 18).toString())) },
        estimatedAmountIn: 832.9,
        estimatedAmountOut: 9.5,
        rawAmountIn: utils.parseUnits('832.9', 18).toString(),
        rawAmountOut: utils.parseUnits('9.5', 18).toString(),
        rawMinAmountOut: utils.parseUnits('9.4525', 18).toString(),
        rawMaxAmountIn: utils.parseUnits('837.0645', 18).toString(),
      },
    });
  };

  beforeEach(() => {
    jest.clearAllMocks();
    primeMocks();
  });

  it('sends a SELL with no price limit', async () => {
    const result = await executeClmmSwap('bsc', WALLET, POOL, 'WBNB', 'SELL', 0.00127146709074549, 0.5);

    expect(result.signature).toBe(TX_HASH);
    const [params] = router.exactInputSingle.mock.calls[0];
    expect(params.amountIn).toBe(RAW_IN);
    expect(params.amountOutMinimum).toBe('994432514004415138');
    expect(params.sqrtPriceLimitX96).toBe('0');
  });

  it('sends a BUY as an exact output of the base token, paid in the quote token', async () => {
    primeBuyQuote();

    const result = await executeClmmSwap('bsc', WALLET, POOL, 'WBNB', 'BUY', 9.5, 0.5);

    expect(result.signature).toBe(TX_HASH);
    const [params] = router.exactOutputSingle.mock.calls[0];
    // Direction: base in the output slot, quote in the input slot. Flipping these would
    // turn "buy 9.5 base" into "sell 9.5 base", which is what #777's report assumed.
    expect(params.tokenOut).toBe(WBNB.address);
    expect(params.tokenIn).toBe(USDT.address);
    expect(params.amountOut).toBe(utils.parseUnits('9.5', 18).toString());
    expect(params.amountInMaximum).toBe(utils.parseUnits('837.0645', 18).toString());
    expect(params.sqrtPriceLimitX96).toBe('0');
  });

  // #777: both structs must carry a deadline. PancakeSwap's SwapRouter02 ABI has the
  // field (Uniswap's does not); omitting it left the struct member undefined and ethers
  // refused to encode the call, so the swap never reached the chain.
  it('sets a near-future deadline on both swap structs', async () => {
    const before = nowSeconds();

    await executeClmmSwap('bsc', WALLET, POOL, 'WBNB', 'SELL', 0.00127146709074549, 0.5);
    primeBuyQuote();
    await executeClmmSwap('bsc', WALLET, POOL, 'WBNB', 'BUY', 9.5, 0.5);

    for (const params of [router.exactInputSingle.mock.calls[0][0], router.exactOutputSingle.mock.calls[0][0]]) {
      expect(typeof params.deadline).toBe('number');
      expect(Number.isInteger(params.deadline)).toBe(true);
      expect(params.deadline).toBeGreaterThanOrEqual(before);
      expect(params.deadline).toBeLessThanOrEqual(before + 600);
    }
  });

  it('encodes the hardware-wallet BUY with the router ABI, deadline included', async () => {
    primeBuyQuote();
    const ethereum = {
      init: jest.fn().mockResolvedValue(undefined),
      provider: {
        getTransactionCount: jest.fn().mockResolvedValue(7),
        sendTransaction: jest.fn().mockResolvedValue({ hash: TX_HASH }),
      },
      chainId: 56,
      isHardwareWallet: jest.fn().mockResolvedValue(true),
      getWallet: jest.fn(),
      getContract: jest.fn(() => ({
        allowance: jest.fn().mockResolvedValue(utils.parseUnits('1000', 18)),
      })),
      prepareGasOptions: jest.fn().mockResolvedValue({}),
      handleTransactionConfirmation: jest.fn().mockResolvedValue({
        confirmed: true,
        signature: TX_HASH,
        receipt: { gasUsed: BigNumber.from(120000), logs: [] },
      }),
    };
    (Ethereum.getInstance as jest.Mock).mockResolvedValue(ethereum);
    const { EthereumLedger } = require('../../../../src/chains/ethereum/ethereum-ledger');
    const ledger = { signTransaction: jest.fn().mockResolvedValue('0xsigned') };
    (EthereumLedger as jest.Mock).mockImplementation(() => ledger);

    const result = await executeClmmSwap('bsc', WALLET, POOL, 'WBNB', 'BUY', 9.5, 0.5);

    expect(result.signature).toBe(TX_HASH);
    expect(ethereum.provider.sendTransaction).toHaveBeenCalledWith('0xsigned');
    const unsigned = ledger.signTransaction.mock.calls[0][1];
    const iface = new utils.Interface(ISwapRouter02ABI);
    const [decoded] = iface.decodeFunctionData('exactOutputSingle', unsigned.data);
    expect(decoded.tokenIn).toBe(USDT.address);
    expect(decoded.tokenOut).toBe(WBNB.address);
    expect(decoded.amountOut.toString()).toBe(utils.parseUnits('9.5', 18).toString());
    expect(decoded.deadline.gt(0)).toBe(true);
  });
});

// The ABI itself is the contract for the fix: this is what #777's runtime call did
// without a deadline. Pinning both directions here means a future ABI or struct change
// that drops the field fails in the unit tests instead of on a live swap.
describe('pancakeswap swap router struct encoding', () => {
  const iface = new utils.Interface(ISwapRouter02ABI);
  const struct = {
    tokenIn: USDT.address,
    tokenOut: WBNB.address,
    fee: 100,
    recipient: WALLET,
    amountOut: utils.parseUnits('9.5', 18).toString(),
    amountInMaximum: utils.parseUnits('837.0645', 18).toString(),
    sqrtPriceLimitX96: '0',
  };

  it('rejects an exactOutputSingle struct with no deadline, as #777 saw', () => {
    expect(() => iface.encodeFunctionData('exactOutputSingle', [struct])).toThrow(/invalid BigNumber value/);
  });

  it('accepts the struct once the deadline is present', () => {
    const data = iface.encodeFunctionData('exactOutputSingle', [{ ...struct, deadline: 1700000000 }]);
    const [decoded] = iface.decodeFunctionData('exactOutputSingle', data);
    expect(decoded.deadline.toNumber()).toBe(1700000000);
  });
});
