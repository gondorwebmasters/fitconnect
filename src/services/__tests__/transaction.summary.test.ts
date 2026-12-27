import {
  Transaction,
  TransactionStatus,
  TransactionType,
} from '../../entities/Transaction';
import { TransactionService } from '../transaction.service';

function transaction(overrides: Partial<Transaction>): Transaction {
  return {
    type: TransactionType.CHARGE,
    status: TransactionStatus.SUCCEEDED,
    amount: 5000,
    amountRefunded: 0,
    created_at: new Date('2026-01-10'),
    ...overrides,
  } as Transaction;
}

async function summaryOf(transactions: Transaction[]) {
  const em = { find: jest.fn().mockResolvedValue(transactions) };
  const service = new TransactionService(em as any, {} as any);
  const response = await service.getUserTransactionsSummary('user-1');
  return (response as any).summary;
}

describe('TransactionService — getUserTransactionsSummary', () => {
  it('should not add a refund to the charged amount', async () => {
    const summary = await summaryOf([
      transaction({}),
      transaction({
        status: TransactionStatus.REFUNDED,
        amount: 3000,
        amountRefunded: 3000,
      }),
      transaction({ type: TransactionType.REFUND, amount: 3000 }),
    ]);

    expect(summary.totalAmount).toBe(5000);
    expect(summary.totalRefunded).toBe(3000);
  });

  it('should keep what is left of a partially refunded charge', async () => {
    const summary = await summaryOf([
      transaction({
        status: TransactionStatus.PARTIALLY_REFUNDED,
        amountRefunded: 1000,
      }),
      transaction({ type: TransactionType.REFUND, amount: 1000 }),
      transaction({ status: TransactionStatus.FAILED }),
    ]);

    expect(summary.totalAmount).toBe(4000);
    expect(summary.totalRefunded).toBe(1000);
  });
});
