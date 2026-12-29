#[cfg_attr(verus_keep_ghost, vstd::prelude::verus_verify)]
mod queue {
    #[cfg(verus_keep_ghost)]
    use vstd::prelude::*;
    #[cfg(verus_keep_ghost)]
    use crate::delegation::policy::rules::delegation_ready;

    #[derive(Clone, Copy)]
    struct Key {
        pub thread: u32,
        pub turn: u32,
        pub message: u32,
        pub payload: u32,
        pub relay: bool,
    }

    #[derive(Clone, Copy)]
    #[repr(u32)]
    enum State {
        Failed = 1,
        Uncertain,
        Legacy,
        Deferred,
    }

    #[derive(Clone, Copy)]
    struct Row {
        pub key: Key,
        pub state: State,
        pub legacy_failure: bool,
        pub target: u32,
    }

    #[derive(Clone, Copy)]
    enum Kind {
        Observe,
        Stop,
        Failed,
        Uncertain,
        Accepted {
            assistant: bool,
        },
        Recheck,
        RecheckFailed,
        RecheckUncertain,
        Recover {
            completed: bool,
            active: bool,
            unresolved: bool,
            failed: bool,
        },
        Routed,
        Rejected,
    }

    #[derive(Clone, Copy)]
    struct Event {
        pub kind: Kind,
        pub request: u32,
        pub source: Key,
        pub target: u32,
    }

    #[derive(Clone, Copy)]
    struct Entry {
        pub index: usize,
        pub state: State,
    }

    struct Plan {
        pub entries: Vec<Entry>,
        pub resolved: bool,
        pub effect: u32,
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(resume =>
        ensures resume <==> paused && resolved && remaining == 0 && request != 0
            && (request == initiated_by || request == destination),
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_resume_input(
        request: u32,
        initiated_by: u32,
        destination: u32,
        paused: bool,
        resolved: bool,
        remaining: u32,
    ) -> bool {
        request != 0 && (request == initiated_by || request == destination)
            && paused && resolved && remaining == 0
    }

    #[cfg_attr(verus_keep_ghost, verus_verify(dual_spec))]
    #[cfg_attr(verus_keep_ghost, verus_spec(result => ensures result == owner(k)))]
    fn owner(k: Key) -> bool {
        k.thread != 0 && k.turn != 0 && k.message != 0 && k.payload != 0 && !k.relay
    }

    #[cfg_attr(verus_keep_ghost, verus_verify(dual_spec))]
    #[cfg_attr(verus_keep_ghost, verus_spec(result => ensures result == original(a, b)))]
    fn original(a: Key, b: Key) -> bool {
        a.thread == b.thread
            && a.turn == b.turn
            && a.message == b.message
            && a.payload == b.payload
            && a.relay == b.relay
    }

    #[cfg_attr(verus_keep_ghost, verus_verify(dual_spec))]
    #[cfg_attr(verus_keep_ghost, verus_spec(result => ensures
        result == selects(row, event, next_turn),
        result ==> !row.key.relay && !event.source.relay && row.key.thread == event.source.thread
            && row.key.payload == event.source.payload && row.key.thread != 0 && row.key.payload != 0,
        result && !(event.kind is Recheck) ==> row.key.turn + 1 == next_turn
            && row.key.message != event.source.message
            && (row.state is Failed || (row.state is Legacy && row.legacy_failure))
            && (event.kind == Kind::Accepted { assistant: true }
              || event.kind == Kind::Recover {completed:true, active:false, unresolved:false, failed:false}),
        result && event.kind is Recheck ==> row.key.turn == event.source.turn
            && row.key.message == event.source.message && !(row.state is Deferred),
        result && event.kind is Recover && next_turn == event.source.turn ==> row.state is Legacy,
    ))]
    fn selects(row: Row, event: Event, next_turn: u32) -> bool {
        let eligible = match event.kind {
            Kind::Accepted { assistant } => assistant,
            Kind::Recover {
                completed,
                active,
                unresolved,
                failed,
            } => {
                completed
                    && !active
                    && !unresolved
                    && !failed
                    && (next_turn != event.source.turn || matches!(row.state, State::Legacy))
            }
            _ => false,
        };
        owner(row.key)
            && owner(event.source)
            && if matches!(event.kind, Kind::Recheck) {
                !matches!(row.state, State::Deferred) && original(row.key, event.source)
            } else {
                eligible
                    && row.key.thread == event.source.thread
                    && row.key.payload == event.source.payload
                    && row.key.message != event.source.message
                    && next_turn > 0
                    && row.key.turn == next_turn - 1
                    && (matches!(row.state, State::Failed)
                        || (matches!(row.state, State::Legacy) && row.legacy_failure))
            }
    }

    #[cfg_attr(verus_keep_ghost, verus_verify(dual_spec))]
    #[cfg_attr(verus_keep_ghost, verus_spec(result => ensures result == targeted(event)))]
    fn targeted(event: Event) -> bool {
        event.request != 0
            && event.request == event.target
            && owner(event.source)
            && matches!(event.kind, Kind::Accepted { .. } | Kind::Recheck)
    }

    #[cfg_attr(verus_keep_ghost, verus_verify(dual_spec))]
    #[cfg_attr(verus_keep_ghost, verus_spec(result => ensures result == authorized(row, request)))]
    fn authorized(row: Row, request: u32) -> bool {
        matches!(row.state, State::Deferred)
            && request != 0
            && row.target == request
            && owner(row.key)
    }

    #[cfg_attr(verus_keep_ghost, verus_verify(dual_spec))]
    #[cfg_attr(verus_keep_ghost, verus_spec(result => ensures
        result == ack(row,event),
        result <==> row.state is Deferred && row.target == event.request && event.request != 0
            && event.request == event.target && !row.key.relay && !event.source.relay
            && row.key.thread != 0 && row.key.thread == event.source.thread
            && row.key.turn != 0 && row.key.turn == event.source.turn
            && row.key.message != 0 && row.key.message == event.source.message
            && row.key.payload != 0 && row.key.payload == event.source.payload,
    ))]
    fn ack(row: Row, event: Event) -> bool {
        authorized(row, event.request)
            && event.target == event.request
            && original(event.source, row.key)
    }

    #[cfg_attr(verus_keep_ghost, verus_verify(dual_spec))]
    #[cfg_attr(verus_keep_ghost, verus_spec(result => ensures result == replace_first_match(event, present, earlier_match)))]
    fn replace_first_match(event: Event, present: bool, earlier_match: bool) -> bool {
        !earlier_match && targeted(event) && (matches!(event.kind, Kind::Recheck) || !present)
    }

    #[cfg_attr(verus_keep_ghost, verus_verify(dual_spec))]
    #[cfg_attr(verus_keep_ghost, verus_spec(result => ensures
        result == retained(row,event,index,len,selected,earlier_match,present),
        !(event.kind is Stop) && !selected && row.state is Deferred
            && (row.target != event.request || event.request == 0 || row.key.relay)
            ==> result == Some(Entry{index,state:State::Failed}),
        (event.kind is Routed || event.kind is Rejected) && !selected && result is None
            ==> index == 0 && event.kind is Routed && ack(row,event),
        event.kind is Rejected && index == 0 && !selected && ack(row,event)
            ==> result == Some(Entry{index,state:State::Failed}),
        (event.kind is RecheckFailed || event.kind is RecheckUncertain) && !selected
            ==> result is Some && result->Some_0.index == index,
        event.kind is RecheckUncertain && !selected && !(row.state is Deferred)
            && original(row.key,event.source) ==> result == Some(Entry{index,state:State::Uncertain}),
    ))]
    fn retained(
        row: Row,
        event: Event,
        index: usize,
        len: usize,
        selected: bool,
        earlier_match: bool,
        present: bool,
    ) -> Option<Entry> {
        if matches!(event.kind, Kind::Stop) {
            None
        } else if selected {
            if replace_first_match(event, present, earlier_match) {
                Some(Entry {
                    index: len,
                    state: State::Deferred,
                })
            } else {
                None
            }
        } else if index == 0 && ack(row, event) && matches!(event.kind, Kind::Routed) {
            None
        } else {
            let state = if (matches!(row.state, State::Deferred) && !authorized(row, event.request))
                || (index == 0 && ack(row, event) && matches!(event.kind, Kind::Rejected))
            {
                State::Failed
            } else if matches!(event.kind, Kind::Uncertain | Kind::RecheckUncertain)
                && !matches!(row.state, State::Deferred)
                && original(row.key, event.source)
            {
                State::Uncertain
            } else {
                row.state
            };
            Some(Entry { index, state })
        }
    }

    #[cfg_attr(verus_keep_ghost, verus_verify(dual_spec))]
    #[cfg_attr(verus_keep_ghost, verus_spec(result =>
        ensures result == appended(event, len, resolved, present),
            (event.kind is RecheckFailed || event.kind is RecheckUncertain) ==> result is None,
    ))]
    fn appended(event: Event, len: usize, resolved: bool, present: bool) -> Option<Entry> {
        if present || resolved {
            None
        } else {
            match event.kind {
                Kind::Failed => Some(Entry {
                    index: len,
                    state: State::Failed,
                }),
                Kind::Uncertain => Some(Entry {
                    index: len,
                    state: State::Uncertain,
                }),
                Kind::Accepted { .. } if targeted(event) => Some(Entry {
                    index: len,
                    state: State::Deferred,
                }),
                _ => None,
            }
        }
    }

    struct Selection {
        reverse_matches: Vec<bool>,
        present: bool,
    }

    #[cfg(verus_keep_ghost)]
    verus! {
        struct Suffix { reverse_matches: Seq<bool>, cursor: u32, present: bool }
        spec fn suffix(q: Seq<Row>, e: Event, i: int) -> Suffix
            decreases q.len() - i,
        {
            if i >= q.len() {
                Suffix { reverse_matches: Seq::empty(), cursor: e.source.turn, present: false }
            } else {
                let later = suffix(q,e,i+1);
                let hit = selects(q[i],e,later.cursor);
                Suffix {
                    reverse_matches: later.reverse_matches.push(hit),
                    cursor: if hit { q[i].key.turn } else { later.cursor },
                    present: later.present || original(q[i].key,e.source),
                }
            }
        }

        struct Prefix { pub entries: Seq<Entry>, pub resolved: bool }
        spec fn emit(s: Seq<Entry>, entry: Option<Entry>) -> Seq<Entry> {
            match entry { Some(row) => s.push(row), None => s }
        }
        spec fn prefix(q: Seq<Row>, e: Event, reverse_matches: Seq<bool>, present: bool, n: nat) -> Prefix
            decreases n,
        {
            if n == 0 { Prefix { entries: Seq::empty(), resolved: false } }
            else {
                let i = (n-1) as nat;
                let earlier = prefix(q,e,reverse_matches,present,i);
                let hit = reverse_matches[q.len()-n];
                Prefix {
                    entries: emit(earlier.entries, retained(q[i as int],e,i as usize,q.len() as usize,
                        hit,earlier.resolved,present)),
                    resolved: earlier.resolved || hit,
                }
            }
        }
        spec fn output(q: Seq<Row>, e: Event) -> Prefix {
            let selection = suffix(q,e,0);
            let p = prefix(q,e,selection.reverse_matches,selection.present,q.len());
            Prefix { entries: emit(p.entries,appended(e,q.len() as usize,p.resolved,selection.present)),
                     resolved: p.resolved }
        }
        spec fn effect(s: Seq<Entry>) -> u32 {
            if s.len() == 0 { 1 } else if (s[0].state is Deferred) { 3 } else { 2 }
        }
    }

    macro_rules! loop_spec {
        ([$($inv:tt)*], $($measure:tt)*) => {
            #[cfg(verus_keep_ghost_body)]
            verus_proof_expr!(invariant([$($inv)*]));
            #[cfg(verus_keep_ghost_body)]
            verus_proof_expr!(decreases(($($measure)*,)));
        }
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(selection =>
        ensures selection.reverse_matches@ == suffix(q@,e,0).reverse_matches, selection.reverse_matches.len() == q.len(),
                selection.present == suffix(q@,e,0).present,
    ))]
    fn select(q: &Vec<Row>, e: Event) -> Selection {
        let mut reverse_matches = Vec::new();
        let mut present = false;
        let mut cursor = e.source.turn;
        let mut i = q.len();
        while i != 0 {
            loop_spec!([i <= q.len(), reverse_matches.len() == q.len()-i,
                reverse_matches@ == suffix(q@,e,i as int).reverse_matches, cursor == suffix(q@,e,i as int).cursor,
                present == suffix(q@,e,i as int).present], i);
            i -= 1;
            let row = q[i];
            let hit = selects(row, e, cursor);
            if hit {
                cursor = row.key.turn;
            }
            reverse_matches.push(hit);
            present = present || original(row.key, e.source);
        }
        Selection { reverse_matches, present }
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(
        ensures final(entries)@ == emit(old(entries)@, entry),
    ))]
    fn emit_entry(entries: &mut Vec<Entry>, entry: Option<Entry>) {
        if let Some(row) = entry {
            entries.push(row);
        }
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(plan =>
        ensures plan.entries@ == output(q@,e).entries, plan.resolved == output(q@,e).resolved,
                plan.effect == effect(plan.entries@),
                e.kind is Recheck ==> (plan.resolved <==> exists|i:int| 0 <= i < q.len()
                    && same_unclassified(#[trigger] q@[i],e.source)),
                chain(q@,e) ==> plan.resolved && plan.entries@ == survivors(q@,e,q.len() as nat)
                    && plan.entries.len() == q.len() - thread_count(q@,e.source.thread,q.len() as nat)
                        + if stages_correction(e) { 1int } else { 0int },
                q.len() > 0 && e.kind is Routed && ack(q@[0],e) ==> plan.entries.len()+1 == q.len()
                    && (forall|j:int| 0 <= j < plan.entries.len() ==> (#[trigger] plan.entries@[j]).index == j+1),
                q.len() > 1 && e.kind is Routed && ack(q@[0],e) ==>
                    (plan.effect == 3 <==> authorized(q@[1],e.request)),
                plan.entries.len() == 0 ==> plan.effect == 1,
                plan.entries.len() > 0 && plan.entries@[0].state is Deferred ==> plan.effect == 3,
                plan.entries.len() > 0 && !(plan.entries@[0].state is Deferred) ==> plan.effect == 2,
    ))]
    fn reduce(q: &Vec<Row>, e: Event) -> Plan {
        let Selection { reverse_matches, present } = select(q, e);
        let mut entries = Vec::new();
        let mut resolved = false;
        let mut i = 0;
        while i < q.len() {
            loop_spec!([i <= q.len(), reverse_matches.len() == q.len(),
                entries@ == prefix(q@,e,reverse_matches@,present,i as nat).entries,
                resolved == prefix(q@,e,reverse_matches@,present,i as nat).resolved], q.len()-i);
            let hit = reverse_matches[q.len() - 1 - i];
            let entry = retained(q[i], e, i, q.len(), hit, resolved, present);
            emit_entry(&mut entries, entry);
            resolved = resolved || hit;
            i += 1;
        }
        let last = appended(e, q.len(), resolved, present);
        emit_entry(&mut entries, last);
        let effect = if entries.is_empty() {
            1
        } else if matches!(entries[0].state, State::Deferred) {
            3
        } else {
            2
        };
        #[cfg(verus_keep_ghost)]
        proof! {
            if e.kind is Recheck {
                recheck_selection(q@, e, 0);
                recheck_prefix(q@, e, reverse_matches@, present, q.len() as nat);
            }
            if chain(q@,e) { resend_progress(q@,e); }
            if q.len() > 0 && e.kind is Routed && ack(q@[0],e) { acknowledgement_progress(q@,e); }
        }
        Plan {
            entries,
            resolved,
            effect,
        }
    }
    #[cfg(verus_keep_ghost)]
    verus! {
        spec fn same_unclassified(row: Row, key: Key) -> bool {
            !(row.state is Deferred) && !key.relay && !row.key.relay
                && key.thread != 0 && row.key.thread == key.thread
                && key.turn != 0 && row.key.turn == key.turn
                && key.message != 0 && row.key.message == key.message
                && key.payload != 0 && row.key.payload == key.payload
        }

        proof fn recheck_selection(q: Seq<Row>, e: Event, i: int)
            requires e.kind is Recheck, 0 <= i <= q.len(),
            ensures suffix(q,e,i).reverse_matches.len() == q.len()-i,
                forall|j:int| i <= j < q.len() ==> suffix(q,e,i).reverse_matches[q.len()-1-j]
                    == same_unclassified(#[trigger] q[j],e.source),
            decreases q.len()-i,
        {
            if i < q.len() {
                recheck_selection(q,e,i+1);
                assert(selects(q[i],e,suffix(q,e,i+1).cursor) == same_unclassified(q[i],e.source));
            }
        }

        proof fn recheck_prefix(q: Seq<Row>, e: Event, reversed: Seq<bool>, present: bool, n: nat)
            requires n <= q.len(), reversed.len() == q.len(),
                forall|i:int| 0 <= i < q.len() ==> reversed[q.len()-1-i]
                    == same_unclassified(#[trigger] q[i],e.source),
            ensures prefix(q,e,reversed,present,n).resolved <==>
                exists|i:int| 0 <= i < n && same_unclassified(#[trigger] q[i],e.source),
            decreases n,
        {
            if n > 0 {
                recheck_prefix(q,e,reversed,present,(n-1) as nat);
                assert(reversed[q.len()-n] == same_unclassified(q[n-1],e.source));
                if same_unclassified(q[n-1],e.source) {
                    assert(exists|i:int| 0 <= i < n && same_unclassified(#[trigger] q[i],e.source));
                }
            }
        }

        spec fn thread_count(q: Seq<Row>, thread: u32, n: nat) -> nat
            decreases n,
        {
            if n == 0 { 0 } else {
                thread_count(q,thread,(n-1) as nat) + if q[n-1].key.thread == thread { 1nat } else { 0nat }
            }
        }

        spec fn chain(q: Seq<Row>, e: Event) -> bool {
            let total = thread_count(q,e.source.thread,q.len());
            &&& q.len() <= usize::MAX
            &&& e.request != 0 && owner(e.source) && 0 < total < e.source.turn
            &&& (e.kind == Kind::Accepted {assistant:true}
                || e.kind == Kind::Recover {completed:true, active:false, unresolved:false, failed:false})
            &&& forall|j:int| 0 <= j < q.len() ==> {
                let row = #[trigger] q[j];
                if row.key.thread == e.source.thread {
                    &&& row.key.turn == e.source.turn - total + thread_count(q,e.source.thread,j as nat)
                    &&& owner(row.key) && row.key.payload == e.source.payload
                    &&& row.key.message != e.source.message
                    &&& (row.state is Failed || (row.state is Legacy && row.legacy_failure))
                    &&& (e.kind is Recover && row.key.turn + 1 == e.source.turn ==> row.state is Legacy)
                } else {
                    row.state is Deferred ==> row.target == e.request && owner(row.key)
                }
            }
        }

        proof fn chain_selection(q: Seq<Row>, e: Event, i: int)
            requires chain(q,e), 0 <= i <= q.len(),
            ensures
                suffix(q,e,i).cursor == e.source.turn - thread_count(q,e.source.thread,q.len())
                    + thread_count(q,e.source.thread,i as nat),
                !suffix(q,e,i).present,
                suffix(q,e,i).reverse_matches.len() == q.len()-i,
                forall|j:int| i <= j < q.len() ==> suffix(q,e,i).reverse_matches[q.len()-1-j]
                    == ((#[trigger] q[j]).key.thread == e.source.thread),
            decreases q.len()-i,
        {
            if i < q.len() {
                chain_selection(q,e,i+1);
                assert(thread_count(q,e.source.thread,(i+1) as nat) == thread_count(q,e.source.thread,i as nat)
                    + if q[i].key.thread == e.source.thread { 1nat } else { 0nat });
                assert(selects(q[i],e,suffix(q,e,i+1).cursor) == (q[i].key.thread == e.source.thread));
            }
        }

        spec fn stages_correction(e: Event) -> bool { e.kind is Accepted && e.target == e.request }
        spec fn survivors(q: Seq<Row>, e: Event, n: nat) -> Seq<Entry>
            decreases n,
        {
            if n == 0 { Seq::empty() } else {
                let earlier = survivors(q,e,(n-1) as nat);
                let row = q[n-1];
                if row.key.thread != e.source.thread {
                    earlier.push(Entry{index:(n-1) as usize,state:row.state})
                } else if stages_correction(e) && thread_count(q,e.source.thread,(n-1) as nat) == 0 {
                    earlier.push(Entry{index:q.len() as usize,state:State::Deferred})
                } else { earlier }
            }
        }

        proof fn chain_projection(q: Seq<Row>, e: Event, reverse_matches: Seq<bool>, n: nat)
            requires chain(q,e), n <= q.len(), reverse_matches.len() == q.len(),
                forall|j:int| 0 <= j < q.len() ==> reverse_matches[q.len()-1-j] == ((#[trigger] q[j]).key.thread == e.source.thread),
            ensures
                prefix(q,e,reverse_matches,false,n).entries == survivors(q,e,n),
                prefix(q,e,reverse_matches,false,n).resolved == (thread_count(q,e.source.thread,n) > 0),
                survivors(q,e,n).len() == n - thread_count(q,e.source.thread,n)
                    + if thread_count(q,e.source.thread,n) > 0 && stages_correction(e) { 1int } else { 0int },
            decreases n,
        {
            if n > 0 {
                chain_projection(q,e,reverse_matches,(n-1) as nat);
                assert(reverse_matches[q.len()-n] == (q[n-1].key.thread == e.source.thread));
            }
        }

        proof fn resend_progress(q: Seq<Row>, e: Event)
            requires chain(q,e),
            ensures output(q,e).resolved, output(q,e).entries == survivors(q,e,q.len()),
                output(q,e).entries.len() == q.len() - thread_count(q,e.source.thread,q.len())
                    + if stages_correction(e) { 1int } else { 0int },
                effect(output(q,e).entries) == effect(survivors(q,e,q.len())),
        {
            chain_selection(q,e,0);
            chain_projection(q,e,suffix(q,e,0).reverse_matches,q.len());
        }

        proof fn routed_selection(q: Seq<Row>, e: Event, i: int)
            requires e.kind is Routed, 0 <= i <= q.len(),
            ensures suffix(q,e,i).reverse_matches.len() == q.len()-i,
                forall|j:int| 0 <= j < q.len()-i ==> !(#[trigger] suffix(q,e,i).reverse_matches[j]),
            decreases q.len()-i,
        {
            if i < q.len() { routed_selection(q,e,i+1); }
        }

        proof fn routed_prefix(q: Seq<Row>, e: Event, reverse_matches: Seq<bool>, present: bool, n: nat)
            requires 0 < q.len() <= usize::MAX, n <= q.len(), e.kind is Routed, ack(q[0],e),
                reverse_matches.len() == q.len(), forall|j:int| 0 <= j < reverse_matches.len() ==> !(#[trigger] reverse_matches[j]),
            ensures !prefix(q,e,reverse_matches,present,n).resolved,
                prefix(q,e,reverse_matches,present,n).entries.len() == if n == 0 { 0int } else { n-1 },
                forall|j:int| 0 <= j < n-1 ==> #[trigger] prefix(q,e,reverse_matches,present,n).entries[j].index == j+1,
                forall|j:int| 0 <= j < n-1 ==> ((#[trigger] prefix(q,e,reverse_matches,present,n).entries[j]).state is Deferred
                    <==> authorized(q[j+1],e.request)),
            decreases n,
        {
            if n > 0 {
                routed_prefix(q,e,reverse_matches,present,(n-1) as nat);
                assert(!reverse_matches[q.len()-n]);
            }
        }

        proof fn acknowledgement_progress(q: Seq<Row>, e: Event)
            requires 0 < q.len() <= usize::MAX, e.kind is Routed, ack(q[0],e),
            ensures output(q,e).entries.len() + 1 == q.len(), !output(q,e).resolved,
                forall|j:int| 0 <= j < q.len()-1 ==> #[trigger] output(q,e).entries[j].index == j+1,
                q.len() == 1 ==> effect(output(q,e).entries) == 1,
                q.len() > 1 ==> (effect(output(q,e).entries) == 3 <==> authorized(q[1],e.request)),
        {
            routed_selection(q,e,0);
            routed_prefix(q,e,suffix(q,e,0).reverse_matches,suffix(q,e,0).present,q.len());
        }

        fn private_recheck_cannot_wake_another_request(a: u32, b: u32, source: Key)
            requires a != 0, b != 0, a != b, owner(source),
        {
            let mut rows = Vec::new();
            let missed = reduce(&rows, Event{kind:Kind::RecheckFailed,request:b,source,target:0});
            let lost = reduce(&rows, Event{kind:Kind::RecheckUncertain,request:b,source,target:0});
            assert(missed.entries.len() == 0 && lost.entries.len() == 0);
            let check = Event{kind:Kind::Recheck,request:b,source,target:a};
            let unrelated = reduce(&rows,check);
            assert(!unrelated.resolved && unrelated.entries.len() == 0);

            rows.push(Row{key:source,state:State::Failed,target:0,legacy_failure:false});
            let shared = reduce(&rows,check);
            assert(same_unclassified(rows@[0],source));
            assert(shared.resolved && shared.entries.len() == 0) by {
                reveal_with_fuel(suffix,3);
                reveal_with_fuel(prefix,3);
            }
            let wake_other = delegation_resume_input(b,a,a,true,shared.resolved,shared.entries.len() as u32);
            let wake_self = delegation_resume_input(a,a,0,true,true,0);
            assert(!wake_other && wake_self);
        }

        fn corrected_after_answer(request: u32, first: Key, resend: Key, correction: Key)
            requires request != 0, owner(first), owner(resend), owner(correction),
                first.turn + 1 == resend.turn, resend.turn + 1 == correction.turn,
                first.thread == resend.thread, resend.thread == correction.thread,
                first.payload == resend.payload, first.message != resend.message,
        {
            let mut queue = Vec::new();
            let failure = reduce(&queue, Event{kind:Kind::Failed, request, source:first, target:0});
            assert(failure.entries.len() == 1 && failure.effect == 2);
            queue.push(Row{key:first,state:failure.entries[0].state,target:0,legacy_failure:false});
            let answer = Event{kind:Kind::Accepted{assistant:true},request,source:resend,target:0};
            assert(chain(queue@,answer)) by { reveal_with_fuel(thread_count,2); }
            let resolved = reduce(&queue,answer);
            assert(resolved.resolved && resolved.entries.len() == 0 && resolved.effect == 1);

            let empty = Vec::new();
            let update = reduce(&empty,Event{kind:Kind::Accepted{assistant:true},request,
                source:correction,target:request});
            assert(update.entries.len() == 1 && update.effect == 3 && update.entries[0].index == 0);
            let blocked = delegation_ready(2,update.entries.len() as u32,0,false,false,false);
            assert(!blocked);
            let mut delivery = Vec::new();
            delivery.push(Row{key:correction,state:update.entries[0].state,target:request,legacy_failure:false});
            let done = reduce(&delivery,Event{kind:Kind::Routed,request,source:correction,target:request});
            assert(done.entries.len() == 0 && done.effect == 1);
            let assessing = delegation_ready(2,done.entries.len() as u32,0,false,false,true);
            let current = delegation_ready(2,done.entries.len() as u32,0,false,false,false);
            assert(!assessing && current);
        }

        fn restore_correction_after_answer(request: u32, first: Key, resend: Key, correction: Key)
            requires request != 0, owner(first), owner(resend), owner(correction),
                first.turn + 1 == resend.turn, resend.turn < correction.turn,
                first.thread == resend.thread, resend.thread == correction.thread,
                first.payload == resend.payload, first.message != resend.message,
        {
            let mut queue = Vec::new();
            queue.push(Row{key:first,state:State::Legacy,target:0,legacy_failure:true});
            queue.push(Row{key:correction,state:State::Deferred,target:request,legacy_failure:false});
            let recover = Event{kind:Kind::Recover{completed:true,active:false,unresolved:false,failed:false},
                request,source:resend,target:0};
            let plan = reduce(&queue,recover);
            assert(plan.resolved && plan.effect == 3 && plan.entries.len() == 1
                && plan.entries[0].index == 1 && plan.entries[0].state is Deferred) by {
                reveal_with_fuel(suffix,4);
                reveal_with_fuel(prefix,4);
            }
        }

        fn fail_resend_correction_ack(request: u32, first: Key, resend: Key)
            requires request != 0, owner(first), owner(resend), first.turn + 1 == resend.turn,
                first.thread == resend.thread, first.payload == resend.payload, first.message != resend.message,
        {
            let mut rows = Vec::new();
            let failed = reduce(&rows, Event{kind:Kind::Failed, request, source:first, target:0});
            assert(failed.entries.len() == 1 && failed.effect == 2);
            let failure = failed.entries[0];
            assert(failure.index == 0 && failure.state is Failed);
            rows.push(Row{key:first, state:failure.state, target:0, legacy_failure:false});

            let correction = Event{kind:Kind::Accepted{assistant:true},request,source:resend,target:request};
            assert(chain(rows@,correction)) by { reveal_with_fuel(thread_count,2); }
            let ready = reduce(&rows,correction);
            assert(ready.resolved && ready.entries.len() == 1);
            let deferred = ready.entries[0];
            assert(deferred.index == rows.len() && deferred.state is Deferred && ready.effect == 3)
                by { reveal_with_fuel(survivors,2); }

            let mut pending = Vec::new();
            pending.push(Row{key:resend,state:deferred.state,target:request,legacy_failure:false});
            let done = reduce(&pending, Event{kind:Kind::Routed,request,source:resend,target:request});
            assert(done.entries.len() == 0 && done.effect == 1);
        }
    }

    #[cfg(target_arch = "wasm32")]
    mod wire {
        use super::*;
        use std::cell::RefCell;

        thread_local! {
            static ROWS: RefCell<Vec<Row>> = const { RefCell::new(Vec::new()) };
            static ENTRIES: RefCell<Vec<Entry>> = const { RefCell::new(Vec::new()) };
        }

        #[no_mangle]
        pub extern "C" fn input_reset() {
            ROWS.with_borrow_mut(Vec::clear);
        }

        #[no_mangle]
        pub extern "C" fn input_push(
            thread: u32,
            turn: u32,
            message: u32,
            payload: u32,
            relay: bool,
            state: u32,
            legacy_failure: bool,
            target: u32,
        ) {
            let state = match state {
                1 => State::Failed,
                2 => State::Uncertain,
                3 => State::Legacy,
                4 => State::Deferred,
                _ => return,
            };
            ROWS.with_borrow_mut(|rows| {
                rows.push(Row {
                    key: Key {
                        thread,
                        turn,
                        message,
                        payload,
                        relay,
                    },
                    state,
                    legacy_failure,
                    target,
                })
            });
        }

        #[no_mangle]
        pub extern "C" fn input_reduce(
            request: u32,
            kind: u32,
            thread: u32,
            turn: u32,
            message: u32,
            payload: u32,
            relay: bool,
            target: u32,
            assistant: bool,
            completed: bool,
            active: bool,
            unresolved: bool,
            failed: bool,
        ) -> u32 {
            let kind = match kind {
                0 => Kind::Observe,
                1 => Kind::Stop,
                2 => Kind::Failed,
                3 => Kind::Uncertain,
                4 => Kind::Accepted { assistant },
                5 => Kind::Recheck,
                6 => Kind::Recover {
                    completed,
                    active,
                    unresolved,
                    failed,
                },
                7 => Kind::Routed,
                8 => Kind::Rejected,
                9 => Kind::RecheckFailed,
                10 => Kind::RecheckUncertain,
                _ => return 0,
            };
            let event = Event {
                kind,
                request,
                source: Key {
                    thread,
                    turn,
                    message,
                    payload,
                    relay,
                },
                target,
            };
            let plan = ROWS.with_borrow(|rows| reduce(rows, event));
            ENTRIES.with_borrow_mut(|entries| *entries = plan.entries);
            plan.effect | ((plan.resolved as u32) << 2)
        }

        #[no_mangle]
        pub extern "C" fn input_length() -> usize {
            ENTRIES.with_borrow(Vec::len)
        }
        #[no_mangle]
        pub extern "C" fn input_index(i: usize) -> usize {
            ENTRIES.with_borrow(|entries| entries.get(i).map_or(usize::MAX, |row| row.index))
        }
        #[no_mangle]
        pub extern "C" fn input_state(i: usize) -> u32 {
            ENTRIES.with_borrow(|entries| entries.get(i).map_or(0, |row| row.state as u32))
        }
    }
}
