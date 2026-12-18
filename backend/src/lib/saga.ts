// Talking to the referral saga (Step Functions). The saga keeps no business state of its own:
// everything it needs (state, excluded hospitals, offer token) lives on the referral row.
import {
  SendTaskSuccessCommand,
  SFNClient,
  StartExecutionCommand,
  StopExecutionCommand,
} from '@aws-sdk/client-sfn';

const sfn = new SFNClient({});
export const SAGA_ARN = process.env.SAGA_ARN ?? '';
export const OFFER_SECONDS = Number(process.env.OFFER_SECONDS ?? 180);

export type OfferDecision = 'ACCEPT' | 'DECLINE' | 'SKIP' | 'CANCELLED';

/** One execution per referral, named after it, so a retried create can't start a second saga. */
export async function startSaga(refId: string, run = refId): Promise<void> {
  try {
    await sfn.send(
      new StartExecutionCommand({
        stateMachineArn: SAGA_ARN,
        name: run,
        input: JSON.stringify({ refId, rounds: 0, offerSeconds: OFFER_SECONDS }),
      }),
    );
  } catch (err) {
    if ((err as Error).name !== 'ExecutionAlreadyExists') throw err;
  }
}

export async function stopSaga(run: string, cause: string): Promise<void> {
  const executionArn = `${SAGA_ARN.replace(':stateMachine:', ':execution:')}:${run}`;
  try {
    await sfn.send(new StopExecutionCommand({ executionArn, cause }));
  } catch (err) {
    if (!['ExecutionDoesNotExist', 'InvalidArn'].includes((err as Error).name)) throw err;
  }
}

/**
 * Wake the saga waiting on an offer. Returns false if it had already moved on
 * (the offer timed out first); the DynamoDB conditions decide who won, not this call.
 */
export async function signalOffer(token: string | undefined, decision: OfferDecision): Promise<boolean> {
  if (!token) return false;
  try {
    await sfn.send(new SendTaskSuccessCommand({ taskToken: token, output: JSON.stringify({ decision }) }));
    return true;
  } catch (err) {
    if (['TaskTimedOut', 'TaskDoesNotExist', 'InvalidToken'].includes((err as Error).name)) return false;
    throw err;
  }
}
