'use client';

import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { refundEventAction, type RefundRun } from '@/app/actions/tickets';
import { eventRefundResult, rupiah } from '@/lib/tickets';
import { Button } from './ui/button';
import { Dialog, DialogCancel } from './ui/dialog';
import { Notice } from './ui/notice';

/**
 * Refunds every paid order of a cancelled event (ADR-0084), confirmed in a dialog. The API does a
 * few orders per call; this keeps asking and shows how far it is. Leaving the page only pauses
 * it: what is left is still counted, and the button carries on.
 */
export function RefundEventDialog({
  organizationId,
  eventId,
  orders,
  amountRupiah,
}: {
  organizationId: string;
  eventId: string;
  orders: number;
  amountRupiah: number;
}) {
  const router = useRouter();
  const status = useRef<HTMLDivElement>(null);
  // The total when the run started: the page's own count changes underneath as orders are done.
  const [total, setTotal] = useState<number | null>(null);
  const [left, setLeft] = useState(0);
  const [result, setResult] = useState<{ tone: 'success' | 'warning'; message: string } | null>(
    null,
  );

  async function start() {
    setResult(null);
    setLeft(orders);
    setTotal(orders);
    // The dialog closes with the button in it: keep the keyboard where the news is.
    status.current?.focus();
    let run: RefundRun | null = null;
    let before = Number.POSITIVE_INFINITY;
    try {
      for (;;) {
        const step = await refundEventAction(organizationId, eventId, run?.runStartedAt ?? null);
        if (!step.ok) {
          setResult({ tone: 'warning', message: step.message });
          break;
        }
        run = step.run;
        setLeft(run.remaining);
        // A step that got nowhere would repeat for ever: stop and say what is left.
        if (run.remaining === 0 || run.stopped || run.remaining >= before) {
          setResult(eventRefundResult(run));
          break;
        }
        before = run.remaining;
      }
    } catch {
      setResult({
        tone: 'warning',
        message: 'The connection was lost. Refunds already sent are safe; start again to carry on.',
      });
    }
    setTotal(null);
    router.refresh();
  }

  const done = total === null ? 0 : Math.max(0, total - left);
  return (
    <div className="stack-sm">
      <div role="status" tabIndex={-1} ref={status}>
        {total !== null ? (
          <p>
            Refunding: {done} of {total} orders done. Keep this page open.
          </p>
        ) : result ? (
          <Notice tone={result.tone} role={null}>
            {result.message}
          </Notice>
        ) : null}
      </div>
      {orders > 0 && total === null ? (
        <Dialog
          trigger={{
            label: orders === 1 ? 'Refund 1 order' : `Refund all ${orders} orders`,
            variant: 'danger-secondary',
          }}
          title={orders === 1 ? 'Refund 1 order?' : `Refund all ${orders} orders?`}
          description={`${rupiah(amountRupiah)} goes back to the buyers: everything they paid. Their tickets stop working right away, and each buyer gets an email when the payment provider confirms.`}
        >
          <div className="cluster">
            <Button variant="danger" onClick={() => void start()}>
              Refund {rupiah(amountRupiah)}
            </Button>
            <DialogCancel>Not now</DialogCancel>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}
