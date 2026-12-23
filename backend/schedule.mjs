// When to leave to arrive by a time. The trip's length depends on when it starts, because of
// rush hour, so each guess is checked against the traffic at that departure.
const MAX_GUESSES = 10, CLOSE_ENOUGH_MS = 15_000;

export function departureFor(secondsFrom, arriveAt) {
  let leaveAt = arriveAt;
  for (let i = 0; i < MAX_GUESSES; i++) {
    const next = arriveAt - secondsFrom(leaveAt) * 1000, change = Math.abs(next - leaveAt);
    leaveAt = next;
    if (change < CLOSE_ENOUGH_MS) break;
  }
  return leaveAt;
}
