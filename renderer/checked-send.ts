/** A checked send did not go out. The message is for the user. */
export class SendRefusedError extends Error {
  constructor(reason: string, textWritten: boolean) {
    super(textWritten ? `${reason}. The text is already in the input box, not submitted` : `Not sent: ${reason}`);
    this.name = 'SendRefusedError';
  }
}

/**
 * One send by a button (draft, plan apply, chip with text): it is refused at an open permission or choice
 * prompt, where its Enter would be the answer. Pass the same object to every write of that send.
 */
export interface CheckedSend {
  textWritten: boolean;
}
