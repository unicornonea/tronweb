import { afterEach, describe, expect, it, vi } from 'vitest';
import { providers, TronWeb, WaitForTransactionReceiptTimeoutError } from '../setup/TronWeb.js';
import type { WaitForTransactionReceiptParameters } from '../../src/types/Trx.js';

const hash = 'ab'.repeat(32);
const receipt = { id: hash, blockNumber: 100, receipt: { energy_usage_total: 42, result: 'SUCCESS' } };

function createNode(host: string) {
    const provider = new providers.HttpProvider(host);
    const request = vi.fn<(...parameters: Parameters<typeof provider.request>) => Promise<unknown>>();
    request.mockRejectedValue(new Error(`Unexpected request to ${host}`));
    provider.request = <T>(...parameters: Parameters<typeof request>) => {
        if (parameters[0] === 'wallet/getnodeinfo') {
            return Promise.resolve({ configNodeInfo: { codeVersion: '4.8.0' } } as T);
        }
        return request(...parameters) as Promise<T>;
    };
    return { provider, request };
}

function setup() {
    const full = createNode('http://full.example');
    const solidity = createNode('http://solidity.example');
    const tronWeb = new TronWeb({ fullNode: full.provider, solidityNode: solidity.provider });
    return { trx: tronWeb.trx, full: full.request, solidity: solidity.request };
}

function blockAt(number: number) {
    return { block_header: { raw_data: { number } } };
}

describe('trx.waitForTransactionReceipt', () => {
    afterEach(() => vi.useRealTimers());

    it('returns the solidified receipt using the normalized hash on the first poll', async () => {
        const { trx, full, solidity } = setup();
        solidity.mockResolvedValueOnce(receipt);

        await expect(trx.waitForTransactionReceipt({ hash: `0X${hash.toUpperCase()}` })).resolves.toBe(receipt);
        expect(solidity.mock.calls).toEqual([['walletsolidity/gettransactioninfobyid', { value: hash }, 'post']]);
        expect(full).not.toHaveBeenCalled();
    });

    it('polls at the default interval while the receipt is unavailable', async () => {
        vi.useFakeTimers();
        const { trx, solidity } = setup();
        solidity.mockResolvedValueOnce({}).mockResolvedValueOnce(null).mockResolvedValueOnce(receipt);

        const pending = trx.waitForTransactionReceipt({ hash });
        expect(solidity).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1_499);
        expect(solidity).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(solidity).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1_500);
        await expect(pending).resolves.toBe(receipt);
        expect(solidity).toHaveBeenCalledTimes(3);
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each([
        { id: hash, blockNumber: 100, result: 'FAILED', resMessage: '6661696c6564' },
        { id: hash, blockNumber: 100, receipt: { result: 'OUT_OF_ENERGY' } },
    ])('returns the receipt of a failed transaction', async (failed) => {
        const { trx, solidity } = setup();
        solidity.mockResolvedValue(failed);

        await expect(trx.waitForTransactionReceipt({ hash })).resolves.toBe(failed);
    });

    it('accepts a native transfer receipt with no execution result field', async () => {
        const { trx, full } = setup();
        const transferReceipt = { id: hash, blockNumber: 100, receipt: { net_usage: 267 } };
        full.mockResolvedValueOnce(transferReceipt);

        await expect(trx.waitForTransactionReceipt({ hash, confirmed: false })).resolves.toBe(
            transferReceipt
        );
    });

    it.each([
        [{ ...receipt, id: 'cd'.repeat(32) }, /did not return a receipt/],
        [{ ...receipt, blockNumber: 0 }, /Invalid block number/],
        [{ ...receipt, blockNumber: '100' }, /Invalid block number/],
    ])('rejects a malformed or unrelated receipt', async (response, message) => {
        const { trx, solidity } = setup();
        solidity.mockResolvedValueOnce(response);

        await expect(trx.waitForTransactionReceipt({ hash })).rejects.toThrow(message);
        expect(solidity).toHaveBeenCalledTimes(1);
    });

    it.each([
        { hash: 'invalid' },
        { timeout: Number.NaN },
        { pollingInterval: -1 },
        { confirmed: 'false' },
    ])('rejects invalid parameters before querying', async (parameters) => {
        const { trx, full, solidity } = setup();

        await expect(
            trx.waitForTransactionReceipt({ hash, ...parameters } as WaitForTransactionReceiptParameters)
        ).rejects.toThrow();
        expect(full).not.toHaveBeenCalled();
        expect(solidity).not.toHaveBeenCalled();
    });

    it('times out at the default deadline even during a request and ignores a late response', async () => {
        vi.useFakeTimers();
        const { trx, solidity } = setup();
        let respond!: (response: unknown) => void;
        solidity.mockImplementationOnce(() => new Promise((resolve) => (respond = resolve)));
        const pending = trx.waitForTransactionReceipt({ hash });
        const assertion = expect(pending).rejects.toBeInstanceOf(WaitForTransactionReceiptTimeoutError);

        await vi.advanceTimersByTimeAsync(89_999);
        expect(solidity).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        await assertion;
        await expect(pending).rejects.toMatchObject({ hash });
        respond(receipt);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(solidity).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('clears a pending poll when the deadline passes', async () => {
        vi.useFakeTimers();
        const { trx, solidity } = setup();
        solidity.mockResolvedValueOnce({});

        const pending = trx.waitForTransactionReceipt({ hash, timeout: 20, pollingInterval: 100 });
        const assertion = expect(pending).rejects.toBeInstanceOf(WaitForTransactionReceiptTimeoutError);
        await vi.advanceTimersByTimeAsync(20);
        await assertion;
        expect(vi.getTimerCount()).toBe(0);
        expect(solidity).toHaveBeenCalledTimes(1);
    });
});
