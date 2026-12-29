// Only the export name and proof annotations depend on the build target.
// The host supplies the last issued Turn ID, even after cancellation or a restart.
#[cfg(verus_keep_ghost)]
use vstd::prelude::verus_verify;

#[cfg_attr(verus_keep_ghost, verus_verify)]
mod kernel {
    #[cfg(verus_keep_ghost)]
    use vstd::prelude::*;

    const IDLE: u32 = 0;
    const RUNNING: u32 = 1;
    const ANSWERED: u32 = 2;
    const COMPLETED: u32 = 3;
    const CANCELLED: u32 = 4;
    const FAILED: u32 = 5;

    const START: u32 = 1;
    const UPDATE: u32 = 2;
    const REPLY: u32 = 3;
    const SETTLE: u32 = 4;
    const STOP: u32 = 5;
    const FAIL: u32 = 6;

    // ECMAScript WhiteSpace and LineTerminator code units (String.prototype.trim).
    macro_rules! whitespace {
        ($unit:expr) => {
            matches!($unit, 0x0009..=0x000d | 0x0020 | 0x00a0 | 0x1680 | 0x2000..=0x200a
                | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
        };
    }

    #[cfg(verus_keep_ghost)]
    verus! {
        spec fn blank(unit: u16) -> bool { whitespace!(unit) }

        pub(crate) open spec fn visible(unit_plus_one: u32) -> bool {
            0 < unit_plus_one <= 0x10000 && !whitespace!((unit_plus_one - 1) as u32)
        }
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(ok =>
        ensures ok <==> visible(unit_plus_one),
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    pub(crate) extern "C" fn reply_unit(unit_plus_one: u32) -> bool {
        unit_plus_one != 0 && unit_plus_one <= 0x10000 && !whitespace!(unit_plus_one - 1)
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(next =>
        ensures
            next <= FAILED,
            next != 0 ==> id != 0,
            event != START && (id != last || !(phase == RUNNING || phase == ANSWERED)) ==> next == 0,
            next == RUNNING <==>
                (event == START && id == last + 1 && ((phase == IDLE && last == 0)
                    || (COMPLETED <= phase <= FAILED && last != 0)))
                || (event == UPDATE && phase == RUNNING && id == last && id != 0),
            next == ANSWERED <==> phase == RUNNING && event == REPLY
                && id == last && id != 0 && visible(unit_plus_one),
            next == COMPLETED <==> phase == ANSWERED && event == SETTLE
                && id == last && id != 0 && visible(unit_plus_one),
            next == CANCELLED <==> (phase == RUNNING || phase == ANSWERED)
                && event == STOP && id == last && id != 0,
            next == FAILED <==> (phase == RUNNING || phase == ANSWERED)
                && event == FAIL && id == last && id != 0,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn transition(last: u32, phase: u32, id: u32, event: u32, unit_plus_one: u32) -> u32 {
        if id == 0 {
            return 0;
        }
        if event == START {
            let ready = (phase == IDLE && last == 0)
                || (phase >= COMPLETED && phase <= FAILED && last != 0);
            return if ready && id - 1 == last { RUNNING } else { 0 };
        }
        if id != last || (phase != RUNNING && phase != ANSWERED) {
            return 0;
        }
        if (event == REPLY || event == SETTLE) && !reply_unit(unit_plus_one) {
            return 0;
        }
        match event {
            UPDATE if phase == RUNNING => RUNNING,
            REPLY if phase == RUNNING => ANSWERED,
            SETTLE if phase == ANSWERED => COMPLETED,
            STOP => CANCELLED,
            FAIL => FAILED,
            _ => 0,
        }
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(active =>
        ensures active <==> phase == 1 && last != 0 && id == last,
    ))]
    pub(crate) fn running(last: u32, phase: u32, id: u32) -> bool {
        transition(last, phase, id, UPDATE, 0) == RUNNING
    }

    #[cfg(verus_keep_ghost)]
    verus! {
        pub(crate) fn complete_visible_turn(id: u32, unit_plus_one: u32)
            requires id != 0, visible(unit_plus_one),
        {
            let answer = transition(id, RUNNING, id, REPLY, unit_plus_one);
            let done = transition(id, answer, id, SETTLE, unit_plus_one);
            assert(answer == ANSWERED && done == COMPLETED);
        }

        fn observe_body(id: u32, unit: u16, Ghost(prefix): Ghost<Seq<u16>>)
            requires id > 0, forall|i: int| 0 <= i < prefix.len() ==> blank(#[trigger] prefix[i]),
        {
            let unit_plus_one = unit as u32 + 1;
            let answered = transition(id, RUNNING, id, REPLY, unit_plus_one);
            let completed = transition(id, answered, id, SETTLE, unit_plus_one);
            let settled = transition(id, ANSWERED, id, SETTLE, unit_plus_one);
            let ghost body = prefix.push(unit);
            assert(body[prefix.len() as int] == unit);
            let ghost nonblank = exists|i: int| 0 <= i < body.len() && !blank(#[trigger] body[i]);
            assert((answered == ANSWERED) == nonblank);
            assert((completed == COMPLETED) == nonblank);
            assert((settled == COMPLETED) == nonblank);
            let empty_reply = transition(id, RUNNING, id, REPLY, 0);
            let empty_settle = transition(id, ANSWERED, id, SETTLE, 0);
            assert(empty_reply == 0 && empty_settle == 0);
        }

        fn cancel_then_restart(a: u32, b: u32, late: u32, unit_plus_one: u32)
            requires a > 0, b == a + 1, late != START, visible(unit_plus_one),
        {
            let stopped = transition(a, RUNNING, a, STOP, 0);
            let active = transition(a, stopped, b, START, 0);
            assert(active == RUNNING);
            let rejected = transition(b, active, a, late, unit_plus_one);
            assert(rejected == 0);
            let replied = transition(b, active, b, REPLY, unit_plus_one);
            let stale_completion = transition(b, replied, a, SETTLE, unit_plus_one);
            assert(stale_completion == 0);
            let completed = transition(b, replied, b, SETTLE, unit_plus_one);
            assert(completed == COMPLETED);
        }
    }
}

mod delegation;
