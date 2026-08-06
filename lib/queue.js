/**
 * A semaphore for the jobs that cost real memory.
 *
 * LibreOffice, Ghostscript and Tesseract each hold a document in memory while
 * they work, and this host runs a dozen other apps alongside this one. Left
 * unbounded, three large conversions arriving together can exhaust the box and
 * take down its neighbours — the failure is not confined to Unbind. So heavy
 * work runs at a fixed width, and everything else waits its turn.
 *
 * Waiting is bounded in both directions: a queue longer than MAX_QUEUE is
 * refused outright rather than accepted and left to rot, and a job that has not
 * started within WAIT_TIMEOUT gives up. Both report 503 so the caller knows to
 * come back rather than that their file was bad.
 */

import { ToolError } from './tools.js';

const MAX_CONCURRENT = Number(process.env.UNBIND_MAX_JOBS) || 2;
const MAX_QUEUE = Number(process.env.UNBIND_MAX_QUEUE) || 8;
const WAIT_TIMEOUT = Number(process.env.UNBIND_QUEUE_TIMEOUT_MS) || 90_000;

let active = 0;
const waiting = [];

/** Starts the next waiting job, if there is room and anyone is waiting. */
function pump() {
  while (active < MAX_CONCURRENT && waiting.length) {
    const next = waiting.shift();
    if (next.settled) continue; // timed out while queued
    clearTimeout(next.timer);
    next.settled = true;
    active += 1;
    next.start();
  }
}

/**
 * Runs `fn` once a slot is free. Resolves with whatever `fn` returns; the slot
 * is released whether it resolves or throws.
 */
export function runHeavy(fn) {
  return new Promise((resolve, reject) => {
    if (waiting.length >= MAX_QUEUE) {
      reject(
        new ToolError(
          'The converter is busy with other files right now. Try again in a minute.',
          503,
        ),
      );
      return;
    }

    const entry = { settled: false, timer: null, start: null };

    entry.start = async () => {
      try {
        resolve(await fn());
      } catch (err) {
        reject(err);
      } finally {
        active -= 1;
        pump();
      }
    };

    entry.timer = setTimeout(() => {
      if (entry.settled) return;
      entry.settled = true;
      reject(
        new ToolError(
          'The converter stayed busy for too long. Try again in a minute.',
          503,
        ),
      );
    }, WAIT_TIMEOUT);

    waiting.push(entry);
    pump();
  });
}

/** Current load, for the health endpoint. */
export function queueStats() {
  return { active, waiting: waiting.length, limit: MAX_CONCURRENT };
}
