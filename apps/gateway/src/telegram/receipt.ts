/** A Telegram update must be replayed if its durable receipt could not be confirmed. */
export class TelegramReceiptWriteFailed extends Error {}
