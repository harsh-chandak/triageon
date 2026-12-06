import { describe, it, expect } from "vitest";
import {
  BOUNDARY_IS_INCLUSIVE,
  ESCALATION_INTERVAL_MS,
  MAX_ESCALATIONS,
  WATCHED_STATUS,
  decideEscalation,
  escalationsEarned,
  higherSeverity,
  type EscalationDecision,
  type EscalationInput
} from "../src/escalation/index.js";
import {
  INCIDENT_STATUSES,
  SEVERITIES,
  type IncidentStatus,
  type Severity
} from "../src/shared/types.js";

/**
 * The policy is pure and small, so it is tested exhaustively rather than
 * sampled: every status in the bound enum, every severity, the boundary on
 * both sides and exactly on it, and the escalation count at 0, 1, 2 and above.
 */

const MINUTE = 60_000;

/** A complete input, so each test states only the field it is about. */
const input = (over: Partial<EscalationInput> = {}): EscalationInput => ({
  status: "awaiting_approval",
  severity: "sev3",
  elapsedMs: 0,
  escalations: 0,
  ...over
});

const decide = (over: Partial<EscalationInput> = {}): EscalationDecision =>
  decideEscalation(input(over));

// ---------------------------------------------------------------------------
// The assumptions this unit makes about enums it does not own
// ---------------------------------------------------------------------------

describe("the enums this policy is derived from", () => {
  it("orders SEVERITIES most severe first, which is what makes the ladder climb", () => {
    // higherSeverity() walks towards index 0. If someone reverses this const,
    // escalation would quietly start de-escalating, and nothing else in the
    // repo would notice. So the ordering is asserted here, not assumed.
    expect(SEVERITIES[0]).toBe("sev1");
    expect([...SEVERITIES]).toEqual(["sev1", "sev2", "sev3"]);
  });

  it("escalates towards the top of the ladder and stops there", () => {
    // Exhaustive over SEVERITIES, keyed by Severity: a new level is a type
    // error here, and the key check below makes it a test failure too.
    const ladder: Record<Severity, Severity | undefined> = {
      sev3: "sev2",
      sev2: "sev1",
      sev1: undefined
    };
    expect(Object.keys(ladder).sort()).toEqual([...SEVERITIES].sort());
    for (const severity of SEVERITIES) {
      expect(higherSeverity(severity)).toBe(ladder[severity]);
    }
  });

  it("watches exactly the status the approval gate parks an incident in", () => {
    expect(WATCHED_STATUS).toBe("awaiting_approval");
    expect([...INCIDENT_STATUSES]).toContain(WATCHED_STATUS);
  });
});

// ---------------------------------------------------------------------------
// Status: every member of the bound enum
// ---------------------------------------------------------------------------

describe("status decides whether there is a watch at all", () => {
  // Keyed by IncidentStatus so adding a status to the enum fails to compile,
  // and the key assertion below fails the suite even without a typecheck.
  const EXPECTED: Record<IncidentStatus, EscalationDecision["action"]> = {
    new: "stop",
    triaging: "stop",
    awaiting_approval: "escalate",
    published: "stop",
    rejected: "stop",
    failed: "stop"
  };

  it("covers every status in INCIDENT_STATUSES and no invented ones", () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...INCIDENT_STATUSES].sort());
  });

  for (const status of INCIDENT_STATUSES) {
    it(`${status}: ${EXPECTED[status]}`, () => {
      // Well past the boundary and with escalations to spare, so the only
      // thing that can produce a stop is the status itself.
      const d = decide({ status, elapsedMs: 99 * MINUTE, escalations: 0 });
      expect(d.action).toBe(EXPECTED[status]);
    });
  }

  it("cancels on a non-gate status even when no time has passed", () => {
    // Status is checked before the clock: a timer that fires early on an
    // incident that has already been approved must still cancel itself.
    for (const status of INCIDENT_STATUSES) {
      if (status === WATCHED_STATUS) continue;
      expect(decide({ status, elapsedMs: 0 }).action).toBe("stop");
      expect(decide({ status, elapsedMs: 1 }).action).toBe("stop");
    }
  });

  it("names the status in the cancellation reason, for the timeline", () => {
    expect(decide({ status: "published", elapsedMs: 99 * MINUTE })).toEqual({
      action: "stop",
      reason:
        "Incident is published, no longer awaiting_approval; the escalation watch is cancelled."
    });
  });
});

// ---------------------------------------------------------------------------
// The ten minute boundary
// ---------------------------------------------------------------------------

describe("the ten minute boundary is INCLUSIVE", () => {
  it("is ten minutes", () => {
    expect(ESCALATION_INTERVAL_MS).toBe(10 * MINUTE);
    expect(BOUNDARY_IS_INCLUSIVE).toBe(true);
  });

  it("waits at one millisecond short of it", () => {
    const d = decide({ elapsedMs: ESCALATION_INTERVAL_MS - 1 });
    expect(d.action).toBe("wait");
    expect(d).toMatchObject({ checkAgainInMs: 1 });
  });

  it("escalates exactly on it", () => {
    // The caller's schedule fires AT the mark, so this is the tick the whole
    // policy exists to serve. Were the comparison exclusive it would do
    // nothing and the gate would sit for a second interval.
    expect(decide({ elapsedMs: ESCALATION_INTERVAL_MS })).toEqual({
      action: "escalate",
      nextSeverity: "sev2",
      escalationNumber: 1,
      reason:
        "No approval after 10 minutes at the gate; escalating sev3 to sev2 (escalation 1 of 2)."
    });
  });

  it("escalates one millisecond after it", () => {
    expect(decide({ elapsedMs: ESCALATION_INTERVAL_MS + 1 }).action).toBe("escalate");
  });

  it("and the constant tells the truth about the comparison", () => {
    // Ties BOUNDARY_IS_INCLUSIVE to the behaviour, so the documented answer
    // cannot drift from the implemented one.
    const onTheMark = decide({ elapsedMs: ESCALATION_INTERVAL_MS }).action === "escalate";
    expect(onTheMark).toBe(BOUNDARY_IS_INCLUSIVE);
  });

  it("counts earned escalations from dwell time alone", () => {
    expect(escalationsEarned(0)).toBe(0);
    expect(escalationsEarned(ESCALATION_INTERVAL_MS - 1)).toBe(0);
    expect(escalationsEarned(ESCALATION_INTERVAL_MS)).toBe(1);
    expect(escalationsEarned(2 * ESCALATION_INTERVAL_MS - 1)).toBe(1);
    expect(escalationsEarned(2 * ESCALATION_INTERVAL_MS)).toBe(2);
    expect(escalationsEarned(37 * ESCALATION_INTERVAL_MS)).toBe(37);
  });

  it("the second boundary needs a second full interval of silence", () => {
    const justBefore = decide({
      severity: "sev2",
      escalations: 1,
      elapsedMs: 2 * ESCALATION_INTERVAL_MS - 1
    });
    expect(justBefore.action).toBe("wait");
    expect(justBefore).toMatchObject({ checkAgainInMs: 1 });

    expect(
      decide({ severity: "sev2", escalations: 1, elapsedMs: 2 * ESCALATION_INTERVAL_MS })
    ).toMatchObject({ action: "escalate", nextSeverity: "sev1", escalationNumber: 2 });
  });
});

// ---------------------------------------------------------------------------
// The escalation count: 0, 1, 2 and above
// ---------------------------------------------------------------------------

describe("escalation is capped at two", () => {
  const forever = 99 * ESCALATION_INTERVAL_MS;

  it("0 escalations: sev3 becomes sev2", () => {
    expect(decide({ severity: "sev3", escalations: 0, elapsedMs: forever })).toMatchObject({
      action: "escalate",
      nextSeverity: "sev2",
      escalationNumber: 1
    });
  });

  it("1 escalation: sev2 becomes sev1", () => {
    expect(decide({ severity: "sev2", escalations: 1, elapsedMs: forever })).toMatchObject({
      action: "escalate",
      nextSeverity: "sev1",
      escalationNumber: 2
    });
  });

  it("2 escalations: the watch stops, however long the gate stays open", () => {
    const d = decide({ severity: "sev1", escalations: 2, elapsedMs: forever });
    expect(d.action).toBe("stop");
    expect(d.reason).toContain("the maximum of 2");
  });

  it("above 2: still stops, and says so in the singular-free wording", () => {
    for (const escalations of [3, 4, 17]) {
      const d = decide({ severity: "sev1", escalations, elapsedMs: forever });
      expect(d.action).toBe("stop");
      expect(d.reason).toContain(`Already escalated ${escalations} times`);
    }
  });

  it("the cap holds even for an incident that still has ladder left", () => {
    // Not reachable by the normal path (two escalations from sev3 land on
    // sev1), but it is what the cap means: two is two, not "until sev1".
    expect(decide({ severity: "sev3", escalations: 2, elapsedMs: forever }).action).toBe("stop");
    expect(decide({ severity: "sev2", escalations: MAX_ESCALATIONS, elapsedMs: forever }).action)
      .toBe("stop");
  });

  it("sev1 never escalates, at any count or dwell time", () => {
    for (const escalations of [0, 1]) {
      for (const elapsedMs of [0, ESCALATION_INTERVAL_MS, forever]) {
        const d = decide({ severity: "sev1", escalations, elapsedMs });
        expect(d.action).not.toBe("escalate");
      }
    }
    const d = decide({ severity: "sev1", escalations: 0, elapsedMs: forever });
    expect(d).toEqual({
      action: "stop",
      reason:
        "Severity is already sev1, the loudest this app has; there is no level above it to escalate to."
    });
  });

  it("a count equal to what the clock earned is not escalated twice", () => {
    // What a schedule that fires twice on one boundary looks like. The second
    // fire sees elapsed == interval with the escalation already applied.
    const d = decide({ severity: "sev2", escalations: 1, elapsedMs: ESCALATION_INTERVAL_MS });
    expect(d.action).toBe("wait");
    expect(d).toMatchObject({ checkAgainInMs: ESCALATION_INTERVAL_MS });
  });
});

// ---------------------------------------------------------------------------
// The whole life of one watch, as the scheduler would drive it
// ---------------------------------------------------------------------------

describe("a watch always terminates", () => {
  it("sev3 left at the gate reaches sev1 in two steps and then stops", () => {
    let severity: Severity = "sev3";
    let escalations = 0;
    const seen: string[] = [];

    // Poll once per interval for an hour - six times the cap.
    for (let tick = 1; tick <= 6; tick += 1) {
      const d = decide({ severity, escalations, elapsedMs: tick * ESCALATION_INTERVAL_MS });
      seen.push(d.action);
      if (d.action === "escalate") {
        severity = d.nextSeverity;
        escalations += 1;
      }
      if (d.action === "stop") break;
    }

    expect(seen).toEqual(["escalate", "escalate", "stop"]);
    expect(severity).toBe("sev1");
    expect(escalations).toBe(MAX_ESCALATIONS);
  });

  it("an approval between ticks ends the watch instead of escalating", () => {
    // The gate was answered after the first escalation; submitDecision has
    // moved the incident to triaging. The timer that was already armed fires.
    const d = decide({
      status: "triaging",
      severity: "sev2",
      escalations: 1,
      elapsedMs: 2 * ESCALATION_INTERVAL_MS
    });
    expect(d.action).toBe("stop");
  });
});

// ---------------------------------------------------------------------------
// Shape: three outcomes that cannot be confused for one another
// ---------------------------------------------------------------------------

describe("the decision shape", () => {
  /** Every combination a caller could present, plus the awkward ones. */
  const everyInput = (): EscalationInput[] => {
    const out: EscalationInput[] = [];
    const elapsed = [
      0,
      1,
      ESCALATION_INTERVAL_MS - 1,
      ESCALATION_INTERVAL_MS,
      ESCALATION_INTERVAL_MS + 1,
      2 * ESCALATION_INTERVAL_MS - 1,
      2 * ESCALATION_INTERVAL_MS,
      3 * ESCALATION_INTERVAL_MS,
      99 * ESCALATION_INTERVAL_MS
    ];
    for (const status of INCIDENT_STATUSES) {
      for (const severity of SEVERITIES) {
        for (const escalations of [0, 1, 2, 3]) {
          for (const elapsedMs of elapsed) {
            out.push({ status, severity, elapsedMs, escalations });
          }
        }
      }
    }
    return out;
  };

  it("covers the full grid", () => {
    expect(everyInput()).toHaveLength(
      INCIDENT_STATUSES.length * SEVERITIES.length * 4 * 9
    );
  });

  it("never returns a falsy or ambiguous instruction", () => {
    // "stop watching" and "wait longer" are opposite orders to a scheduler.
    // Neither may be falsy and neither may be mistaken for the other.
    for (const i of everyInput()) {
      const d = decideEscalation(i);
      expect(d).toBeTruthy();
      expect(["escalate", "wait", "stop"]).toContain(d.action);
      expect(d.reason.length).toBeGreaterThan(0);
      expect(d.reason.endsWith(".")).toBe(true);
      if (d.action === "wait") {
        expect(Number.isFinite(d.checkAgainInMs)).toBe(true);
        expect(d.checkAgainInMs).toBeGreaterThan(0);
      }
      if (d.action === "stop") {
        expect("checkAgainInMs" in d).toBe(false);
        expect("nextSeverity" in d).toBe(false);
      }
    }
  });

  it("only ever escalates upwards, once, and within the cap", () => {
    for (const i of everyInput()) {
      const d = decideEscalation(i);
      if (d.action !== "escalate") continue;
      expect(i.status).toBe(WATCHED_STATUS);
      expect(d.nextSeverity).not.toBe(i.severity);
      // Upwards is towards index 0 in the bound enum.
      expect(SEVERITIES.indexOf(d.nextSeverity)).toBe(SEVERITIES.indexOf(i.severity) - 1);
      expect(d.escalationNumber).toBe(i.escalations + 1);
      expect(d.escalationNumber).toBeGreaterThanOrEqual(1);
      expect(d.escalationNumber).toBeLessThanOrEqual(MAX_ESCALATIONS);
    }
  });
});

// ---------------------------------------------------------------------------
// Purity
// ---------------------------------------------------------------------------

describe("purity, which is the acceptance criterion", () => {
  it("reads no clock: Date.now() is the caller's job", () => {
    // Counted rather than mocked for the whole test, so the window in which
    // Date.now is replaced contains nothing but the two calls being measured.
    const realNow: () => number = Date.now;
    let calls = 0;
    let onTheMark: EscalationDecision;
    let atZero: EscalationDecision;
    Date.now = () => {
      calls += 1;
      return realNow();
    };
    try {
      onTheMark = decide({ elapsedMs: ESCALATION_INTERVAL_MS });
      atZero = decide({ elapsedMs: 0 });
    } finally {
      Date.now = realNow;
    }
    expect(calls).toBe(0);
    expect(onTheMark.action).toBe("escalate");
    expect(atZero.action).toBe("wait");
  });

  it("is referentially transparent: same input, same decision, every time", () => {
    const i = input({ severity: "sev2", escalations: 1, elapsedMs: 11 * MINUTE });
    const first = decideEscalation(i);
    for (let n = 0; n < 5; n += 1) {
      expect(decideEscalation(i)).toEqual(first);
    }
    // And it does not mutate what it was handed.
    expect(i).toEqual({
      status: "awaiting_approval",
      severity: "sev2",
      escalations: 1,
      elapsedMs: 11 * MINUTE
    });
  });

  it("a broken clock never escalates and never yields a NaN delay", () => {
    // A negative elapsed time means the clock went backwards; NaN means a
    // caller did arithmetic on an undefined timestamp; Infinity means it
    // subtracted one. None is a reason to wake someone, and none may become a
    // schedule delay of NaN seconds - a timer that never fires would silently
    // disable the watch this module exists to drive.
    for (const elapsedMs of [-1, -ESCALATION_INTERVAL_MS, Number.NaN, Infinity, -Infinity]) {
      const d = decide({ elapsedMs });
      expect(d.action).toBe("wait");
      expect(d).toMatchObject({ checkAgainInMs: ESCALATION_INTERVAL_MS });
    }
  });

  it("a broken counter falls back to zero, and the ladder is the backstop", () => {
    // Folding a bad count to 0 can produce an escalation, unlike a bad clock,
    // and that is the safer of the two directions: treating it as "already at
    // the cap" would cancel the watch and hide the gate instead of the bug.
    // The damage is bounded without the counter anyway - severity can only
    // climb to sev1, after which the ladder itself stops the escalation.
    for (const escalations of [-1, Number.NaN, Infinity, -Infinity]) {
      expect(decide({ escalations, elapsedMs: ESCALATION_INTERVAL_MS })).toMatchObject({
        action: "escalate",
        escalationNumber: 1
      });
      expect(decide({ escalations, severity: "sev1", elapsedMs: 99 * MINUTE }).action).toBe(
        "stop"
      );
    }
    // A fractional count is floored, not rounded up into an extra escalation.
    expect(
      decide({ escalations: 1.9, severity: "sev2", elapsedMs: 2 * ESCALATION_INTERVAL_MS })
    ).toMatchObject({ action: "escalate", escalationNumber: 2 });
  });
});

/**
 * The cap the message names must be a cap the ladder can actually reach.
 *
 * MAX_ESCALATIONS is two, but an incident opened at sev2 has exactly one rung
 * above it, so the second escalation is unreachable for it. The reason string
 * is what an on-call reads at 3am to decide whether another escalation is
 * coming; "escalation 1 of 2" on a sev2 incident promises one that never will.
 */
describe("the cap the reason sentence names", () => {
  it("counts rungs, not just the counter, so a sev2 incident is told 1 of 1", () => {
    const decision = decideEscalation({
      status: "awaiting_approval",
      severity: "sev2",
      elapsedMs: ESCALATION_INTERVAL_MS,
      escalations: 0
    });

    expect(decision.action).toBe("escalate");
    expect(decision).toMatchObject({ nextSeverity: "sev1", escalationNumber: 1 });
    if (decision.action !== "escalate") throw new Error("unreachable");
    expect(decision.reason).toContain("escalation 1 of 1");
    expect(decision.reason).not.toContain("of 2");
  });

  it("still says 1 of 2 from sev3, where both escalations are reachable", () => {
    const decision = decideEscalation({
      status: "awaiting_approval",
      severity: "sev3",
      elapsedMs: ESCALATION_INTERVAL_MS,
      escalations: 0
    });

    if (decision.action !== "escalate") throw new Error("expected an escalation");
    expect(decision.reason).toContain("escalation 1 of 2");
  });

  it("says 2 of 2 on the second, climbing from sev3 through sev2", () => {
    const decision = decideEscalation({
      status: "awaiting_approval",
      severity: "sev2",
      elapsedMs: ESCALATION_INTERVAL_MS * 2,
      escalations: 1
    });

    if (decision.action !== "escalate") throw new Error("expected an escalation");
    expect(decision.reason).toContain("escalation 2 of 2");
  });

  it("never names a cap below the escalation it is announcing", () => {
    for (const severity of SEVERITIES) {
      for (let escalations = 0; escalations < MAX_ESCALATIONS; escalations += 1) {
        const decision = decideEscalation({
          status: "awaiting_approval",
          severity,
          elapsedMs: ESCALATION_INTERVAL_MS * (escalations + 1),
          escalations
        });
        if (decision.action !== "escalate") continue;
        const match = /escalation (\d+) of (\d+)/.exec(decision.reason);
        expect(match).not.toBeNull();
        const [, nth, cap] = match as RegExpExecArray;
        expect(Number(cap)).toBeGreaterThanOrEqual(Number(nth));
      }
    }
  });
});
