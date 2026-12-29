macro_rules! machine {
    ($name:ident {
        $( $event:ident = $code:literal ),+;
        $( $from:literal, $when:ident => $to:literal [$guard:literal] ),+ $(,)?
    }) => {
        #[cfg_attr(verus_keep_ghost, vstd::prelude::verus_verify)]
        mod $name {
            #[cfg(verus_keep_ghost)]
            use vstd::prelude::*;

            const REJECTED: u32 = 0;
            const PHASE_OFFSET: u32 = 1;
            $( #[cfg(not(verus_keep_ghost))] pub(super) const $event: u32 = $code; )+

            #[cfg(verus_keep_ghost)]
            verus! {
                $( pub(super) open const $event: u32 = $code; )+
            }

            #[cfg_attr(verus_keep_ghost, vstd::prelude::verus_spec(next =>
                ensures
                    $( !(phase == $from && event == $when && (!$guard || authorized)) || next == $to + 1, )+
                    next == 0 $(
                        || (phase == $from && event == $when && (!$guard || authorized) && next == $to + 1)
                    )+,
            ))]
            pub(super) fn step(phase: u32, event: u32, authorized: bool) -> u32 {
                match (phase, event) {
                    $( ($from, $when) if !$guard || authorized => $to + PHASE_OFFSET, )+
                    _ => REJECTED,
                }
            }
        }
    };
}

machine!(routing {
    CONSULT = 1,
    ASK_PROJECT = 2,
    ANSWER = 3,
    SELECT_PROJECT = 4,
    DELEGATE = 5,
    WITHDRAW = 6;
    0, CONSULT => 1 [false],
    0, ASK_PROJECT => 2 [false],
    2, ANSWER => 0 [true],
    0, SELECT_PROJECT => 3 [true],
    3, DELEGATE => 4 [true],
    0, WITHDRAW => 5 [false],
    2, WITHDRAW => 5 [false],
    3, WITHDRAW => 5 [false],
});

machine!(delivery {
    RECORD = 1,
    SEND = 2,
    RECEIVE = 3,
    UNDELIVERED = 4,
    UNCERTAIN = 5,
    CONFIRM_RECEIVED = 6,
    CONFIRM_UNDELIVERED = 7,
    RETRY = 8,
    ABANDON = 9,
    CANCEL = 10,
    CONFIRM_CANCEL = 11;
    0, RECORD => 1 [true],
    1, SEND => 2 [true],
    2, RECEIVE => 3 [true],
    2, UNDELIVERED => 4 [false],
    2, UNCERTAIN => 5 [false],
    5, CONFIRM_RECEIVED => 3 [true],
    5, CONFIRM_UNDELIVERED => 4 [false],
    4, RETRY => 1 [true],
    4, ABANDON => 6 [false],
    1, CANCEL => 7 [false],
    2, CANCEL => 7 [false],
    5, CANCEL => 7 [false],
    7, CONFIRM_CANCEL => 8 [true],
});

machine!(coordinator {
    ENQUEUE = 1,
    START = 2,
    CONSULT = 3,
    ASK = 4,
    ANSWER = 5,
    CANCEL = 6,
    CONTINUE = 7,
    ASSIGN = 8,
    ASSESS = 9,
    INQUIRE = 10,
    FACTS = 11,
    RESOLVE = 12,
    ASK_OWNER = 13,
    OWNER_RESPONSE = 14,
    ADJUST = 15,
    STOP = 16,
    AGGREGATE = 17,
    FAILED = 18,
    RETRY = 19,
    RECORDED = 20,
    ABANDON = 21;
    0, ENQUEUE => 1 [false],
    0, START => 2 [true],
    1, START => 2 [true],
    2, CONSULT => 3 [false],
    2, ASK => 4 [false],
    4, ANSWER => 2 [true],
    4, CANCEL => 5 [false],
    2, CONTINUE => 6 [true],
    2, ASSIGN => 6 [true],
    6, ASSESS => 7 [false],
    7, INQUIRE => 8 [false],
    8, FACTS => 7 [false],
    7, RESOLVE => 9 [true],
    7, ASK_OWNER => 10 [false],
    10, OWNER_RESPONSE => 7 [true],
    9, ADJUST => 6 [true],
    9, STOP => 11 [true],
    9, AGGREGATE => 12 [true],
    6, AGGREGATE => 12 [true],
    0, CANCEL => 5 [false],
    1, CANCEL => 5 [false],
    2, CANCEL => 5 [false],
    2, FAILED => 13 [false],
    13, RETRY => 1 [true],
    13, RECORDED => 14 [true],
    13, ABANDON => 15 [false],
});

machine!(work {
    ASSIGN = 1,
    START = 2,
    INSTRUCT = 3,
    VERIFY = 4,
    REPORT = 5,
    NEXT = 6,
    REVISE = 7,
    INTERRUPTED = 8,
    RETRY = 9,
    ABANDON = 10,
    CONFIRM_STOP = 11,
    CANCEL = 12,
    DEPENDENCY_FAILED = 13;
    0, ASSIGN => 1 [true],
    1, START => 2 [true],
    2, INSTRUCT => 2 [false],
    2, VERIFY => 3 [false],
    3, REPORT => 4 [true],
    2, NEXT => 1 [true],
    3, NEXT => 1 [true],
    3, REVISE => 1 [false],
    4, REVISE => 1 [false],
    1, INTERRUPTED => 5 [false],
    2, INTERRUPTED => 5 [false],
    3, INTERRUPTED => 5 [false],
    5, RETRY => 1 [true],
    5, ABANDON => 6 [false],
    5, CONFIRM_STOP => 7 [true],
    0, CANCEL => 7 [true],
    1, CANCEL => 7 [true],
    0, DEPENDENCY_FAILED => 8 [false],
    1, DEPENDENCY_FAILED => 8 [false],
});

machine!(slot {
    RESERVE = 1,
    STARTED = 2,
    STOP = 3,
    SETTLED = 4,
    UNCERTAIN = 5,
    RECONCILED_RUNNING = 6,
    RECONCILED_STOPPING = 7,
    RECONCILED_SETTLED = 8;
    0, RESERVE => 1 [true],
    1, STARTED => 2 [true],
    1, STOP => 3 [true],
    2, STOP => 3 [true],
    1, SETTLED => 0 [true],
    2, SETTLED => 0 [true],
    3, SETTLED => 0 [true],
    1, UNCERTAIN => 4 [false],
    2, UNCERTAIN => 4 [false],
    3, UNCERTAIN => 4 [false],
    4, RECONCILED_RUNNING => 2 [true],
    4, RECONCILED_STOPPING => 3 [true],
    4, RECONCILED_SETTLED => 0 [true],
});

machine!(instruction {
    INTERRUPT = 1,
    QUEUE = 2,
    DISPATCH = 3,
    RECEIVED = 4,
    UNCERTAIN = 5,
    CONFIRM_RECEIVED = 6,
    CONFIRM_UNDELIVERED = 7,
    APPLIED = 8,
    WITHDRAW = 9;
    0, INTERRUPT => 1 [false],
    0, QUEUE => 2 [false],
    2, DISPATCH => 1 [false],
    1, RECEIVED => 3 [false],
    1, UNCERTAIN => 4 [false],
    4, CONFIRM_RECEIVED => 3 [false],
    4, CONFIRM_UNDELIVERED => 1 [false],
    3, APPLIED => 5 [true],
    2, WITHDRAW => 6 [false],
});

machine!(question {
    PRESENT = 1,
    ANSWER = 2,
    APPLY = 3,
    INVALIDATE = 4;
    0, PRESENT => 1 [false],
    1, ANSWER => 2 [true],
    2, APPLY => 3 [false],
    0, INVALIDATE => 4 [false],
    1, INVALIDATE => 4 [false],
    2, INVALIDATE => 4 [false],
});

machine!(approval {
    DENY_SCOPE = 1,
    REQUEST = 2,
    ALLOW = 3,
    GRANT = 4,
    REJECT = 5,
    CONSUME = 6,
    INVALIDATE = 7;
    0, DENY_SCOPE => 1 [true],
    0, REQUEST => 2 [true],
    0, ALLOW => 3 [true],
    2, GRANT => 3 [true],
    2, REJECT => 1 [true],
    3, CONSUME => 4 [true],
    2, INVALIDATE => 5 [false],
    3, INVALIDATE => 5 [false],
});

machine!(recovery {
    STOP = 1,
    SETTLED = 2,
    CONFIRM_CANCEL = 3,
    UNCERTAIN = 4,
    UNDELIVERED = 5,
    RUNNING = 6,
    CONFIRMED_SETTLED = 7,
    RECEIVED = 8,
    ASK = 9,
    ANSWER = 10,
    RECONCILE_CANCEL = 11,
    CANCEL_RUNNING = 12,
    CANCEL_SETTLED = 13,
    CANCEL_UNKNOWN = 14,
    FAILED = 15,
    RETRY = 16,
    ABANDON = 17;
    0, STOP => 1 [true],
    0, SETTLED => 2 [false],
    1, SETTLED => 2 [false],
    1, CONFIRM_CANCEL => 3 [false],
    4, STOP => 1 [true],
    5, STOP => 1 [true],
    0, UNCERTAIN => 6 [false],
    6, UNDELIVERED => 7 [false],
    6, RUNNING => 0 [true],
    6, CONFIRMED_SETTLED => 2 [false],
    6, RECEIVED => 0 [false],
    6, ASK => 5 [false],
    5, ANSWER => 6 [true],
    1, UNCERTAIN => 8 [false],
    6, RECONCILE_CANCEL => 8 [true],
    8, CANCEL_RUNNING => 1 [false],
    8, CONFIRM_CANCEL => 3 [false],
    8, CANCEL_SETTLED => 2 [false],
    8, CANCEL_UNKNOWN => 8 [false],
    0, FAILED => 4 [false],
    6, FAILED => 4 [false],
    4, RETRY => 9 [true],
    4, ASK => 5 [false],
    4, ABANDON => 10 [false],
});

machine!(review {
    UNNEEDED = 1,
    REQUIRE = 2,
    START = 3,
    PASS = 4,
    FINDINGS = 5,
    FAILED = 6,
    ASSESS = 7,
    FIX = 8,
    REVISED = 9,
    OPTIONAL = 10,
    REPORT = 11,
    ASK = 12,
    ANSWER = 13,
    RECOVER = 14,
    RETRY = 15,
    ABANDON = 16,
    CANCEL = 17,
    OUTDATED = 18,
    REVIEW_AGAIN = 19;
    0, UNNEEDED => 1 [false],
    0, REQUIRE => 2 [true],
    2, START => 3 [true],
    3, PASS => 4 [false],
    3, FINDINGS => 5 [false],
    3, FAILED => 6 [false],
    5, ASSESS => 7 [false],
    7, FIX => 8 [true],
    8, REVISED => 2 [true],
    7, OPTIONAL => 4 [true],
    5, REPORT => 9 [true],
    7, ASK => 10 [false],
    10, ANSWER => 7 [true],
    6, RECOVER => 11 [false],
    11, RETRY => 2 [true],
    11, ABANDON => 12 [false],
    2, CANCEL => 13 [false],
    3, CANCEL => 13 [false],
    5, CANCEL => 13 [false],
    7, CANCEL => 13 [false],
    10, CANCEL => 13 [false],
    8, CANCEL => 13 [false],
    11, CANCEL => 13 [false],
    2, OUTDATED => 14 [false],
    3, OUTDATED => 14 [false],
    4, OUTDATED => 14 [false],
    5, OUTDATED => 14 [false],
    7, OUTDATED => 14 [false],
    10, OUTDATED => 14 [false],
    14, REVIEW_AGAIN => 2 [true],
});

machine!(aggregate {
    PLAN = 1,
    WAIT = 2,
    READY = 3,
    SUMMARIZE = 4,
    PUBLISH = 5,
    REVISE = 6,
    FAIL = 7,
    WAIT_ACTIVE = 8,
    CONFIRM_FAILURE = 9,
    STOP = 10,
    CONFIRM_STOP = 11,
    ALREADY_SETTLED = 12;
    0, PLAN => 1 [true],
    1, WAIT => 1 [false],
    1, READY => 2 [true],
    2, SUMMARIZE => 3 [false],
    3, PUBLISH => 4 [true],
    2, REVISE => 1 [false],
    3, REVISE => 1 [false],
    0, FAIL => 5 [true],
    1, FAIL => 5 [true],
    5, WAIT_ACTIVE => 5 [false],
    5, CONFIRM_FAILURE => 6 [true],
    0, STOP => 7 [false],
    1, STOP => 7 [false],
    2, STOP => 7 [false],
    3, STOP => 7 [false],
    7, CONFIRM_STOP => 8 [true],
    7, ALREADY_SETTLED => 1 [true],
});

machine!(report {
    RECORD = 1,
    HOLD = 2,
    CANDIDATE = 3,
    INVALIDATE = 4,
    BEGIN = 5,
    COMMIT = 6,
    UNCERTAIN = 7,
    CONFIRM_PUBLISHED = 8,
    CONFIRM_UNPUBLISHED = 9;
    0, RECORD => 1 [true],
    1, HOLD => 2 [false],
    1, CANDIDATE => 3 [false],
    2, CANDIDATE => 3 [false],
    3, INVALIDATE => 4 [false],
    3, BEGIN => 5 [true],
    5, INVALIDATE => 4 [false],
    5, COMMIT => 6 [true],
    3, UNCERTAIN => 7 [false],
    5, UNCERTAIN => 7 [false],
    7, CONFIRM_PUBLISHED => 6 [true],
    7, CONFIRM_UNPUBLISHED => 1 [true],
});

machine!(handling {
    READ = 1,
    HANDLE = 2,
    HOLD = 3,
    EXPIRE = 4,
    RESUME = 5,
    STALE_EXPIRY = 6,
    REOPEN = 7;
    0, READ => 1 [false],
    2, HANDLE => 3 [false],
    2, HOLD => 4 [true],
    4, EXPIRE => 2 [true],
    4, RESUME => 2 [false],
    4, STALE_EXPIRY => 4 [true],
    3, REOPEN => 2 [false],
});

machine!(decision {
    DECIDE = 1,
    PROPOSE = 2,
    CONFIRM = 3,
    CORRECT = 4,
    FORGET = 5;
    0, DECIDE => 1 [true],
    0, PROPOSE => 2 [false],
    2, CONFIRM => 1 [true],
    1, PROPOSE => 1 [false],
    1, CORRECT => 3 [true],
    2, CORRECT => 3 [true],
    1, FORGET => 4 [true],
    2, FORGET => 4 [true],
});

machine!(note {
    READ = 1,
    SAVE = 2,
    CONFLICT = 3;
    0, READ => 1 [false],
    1, SAVE => 2 [true],
    1, CONFLICT => 3 [true],
    3, READ => 1 [false],
});

mod input;
mod memory;
mod policy;

#[cfg_attr(verus_keep_ghost, vstd::prelude::verus_verify)]
mod wire {
    use super::{
        aggregate, approval, coordinator, decision, delivery, handling, instruction, note,
        question, recovery, report, review, routing, slot, work,
    };

    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    pub extern "C" fn delegation_step(
        machine: u32,
        phase: u32,
        event: u32,
        authorized: bool,
    ) -> u32 {
        match machine {
            1 => routing::step(phase, event, authorized),
            2 => delivery::step(phase, event, authorized),
            3 => coordinator::step(phase, event, authorized),
            4 => work::step(phase, event, authorized),
            5 => slot::step(phase, event, authorized),
            7 => instruction::step(phase, event, authorized),
            8 => question::step(phase, event, authorized),
            9 => approval::step(phase, event, authorized),
            10 => recovery::step(phase, event, authorized),
            11 => review::step(phase, event, authorized),
            12 => aggregate::step(phase, event, authorized),
            13 => report::step(phase, event, authorized),
            14 => handling::step(phase, event, authorized),
            15 => decision::step(phase, event, authorized),
            16 => note::step(phase, event, authorized),
            _ => 0,
        }
    }
}
