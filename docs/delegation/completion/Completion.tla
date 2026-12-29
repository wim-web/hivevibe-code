--------------------------- MODULE Completion ---------------------------
EXTENDS Integers
CONSTANT Recheck
VARIABLES wanted, finished, received, otherDone, draft, published
vars == <<wanted, finished, received, otherDone, draft, published>>

\* One open request, two required workers A and B. Only A may get one edit.
Init == /\ wanted = 1 /\ finished = 0 /\ received = 0
        /\ otherDone = FALSE /\ draft = 0 /\ published = 0

Edit == /\ published = 0 /\ wanted = 1
        /\ wanted' = 2
        /\ UNCHANGED <<finished, received, otherDone, draft, published>>

\* A finishes each revision in order. Reports may arrive out of order.
FinishA == /\ published = 0 /\ finished < wanted
           /\ finished' = finished + 1
           /\ UNCHANGED <<wanted, received, otherDone, draft, published>>

ReceiveA(v) ==
    /\ published = 0 /\ v \in 1..finished
    /\ received' = IF v > received THEN v ELSE received
    /\ UNCHANGED <<wanted, finished, otherDone, draft, published>>

ReceiveB == /\ published = 0 /\ ~otherDone
            /\ otherDone' = TRUE
            /\ UNCHANGED <<wanted, finished, received, draft, published>>

\* A draft is built only for the latest revision at the time of assembly.
Prepare == /\ published = 0 /\ otherDone /\ received = wanted
           /\ draft # wanted /\ draft' = wanted
           /\ UNCHANGED <<wanted, finished, received, otherDone, published>>

\* Compare and insert into the origin conversation in the same logical step.
Publish == /\ published = 0 /\ draft # 0
           /\ (~Recheck \/ draft = wanted)
           /\ published' = draft
           /\ UNCHANGED <<wanted, finished, received, otherDone, draft>>

Done == /\ published # 0 /\ UNCHANGED vars
Next == Edit \/ FinishA \/ (\E v \in 1..2: ReceiveA(v)) \/ ReceiveB
        \/ Prepare \/ Publish \/ Done

Types == /\ wanted \in 1..2 /\ finished \in 0..wanted
         /\ received \in 0..finished /\ otherDone \in BOOLEAN
         /\ draft \in 0..received /\ published \in 0..draft
AllRequired == published # 0 => (otherDone /\ received >= published)
CurrentAtPublish == published # 0 => published = wanted
=============================================================================
