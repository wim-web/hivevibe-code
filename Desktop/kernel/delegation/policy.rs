#[cfg_attr(verus_keep_ghost, vstd::prelude::verus_verify)]
pub(super) mod rules {
    use super::super::{
        aggregate, approval, coordinator, delivery, handling, instruction, question, recovery,
        report, routing, slot, work,
    };
    use crate::kernel;

    #[cfg(verus_keep_ghost)]
    use vstd::prelude::*;

    const STOP_REQUESTED: u32 = 8;
    const STOP_ALL: u32 = 1;
    const STOP_REVIEWS: u32 = 2;
    const STOP_WORK: u32 = 3;
    const READ_FLAG: u32 = 8;
    const BLOCKED: u32 = 0;
    const EMPTY: u32 = 1;
    const ALL_CURRENT: u32 = 2;
    const SUCCESS: u32 = 1;
    const FAILURE: u32 = 2;
    const CANCELLED: u32 = 3;
    const FAILED_AGGREGATE: u32 = 6;
    const STOPPED_AGGREGATE: u32 = 8;

    const ANSWER: u32 = 1;
    const CLARIFY: u32 = 2;
    const SUMMARY: u32 = 3;
    const WORK: u32 = 4;
    const DELEGATE: u32 = 5;
    const CHANGE: u32 = 6;
    const PLAN: u32 = 7;
    const ORIGINAL_TEXT: u32 = 1;
    const RENDERED_TEXT: u32 = 2;

    #[cfg_attr(verus_keep_ghost, verus_spec(source =>
        ensures
            source == 0 || source == ORIGINAL_TEXT || source == RENDERED_TEXT,
            source == ORIGINAL_TEXT <==> kernel::visible(original) && (
                kind == ANSWER || kind == CLARIFY || kind == SUMMARY ||
                kind == DELEGATE || kind == CHANGE || kind == PLAN),
            source == RENDERED_TEXT <==> kernel::visible(rendered) && (
                (kind == WORK && kernel::visible(original)) ||
                ((kind == DELEGATE || kind == CHANGE || kind == PLAN) && !kernel::visible(original))),
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_owner_reply(
        kind: u32,
        original: u32,
        rendered: u32,
    ) -> u32 {
        let structured = kind == DELEGATE || kind == CHANGE || kind == PLAN;
        if kernel::reply_unit(original) && (structured || kind == ANSWER || kind == CLARIFY || kind == SUMMARY) {
            ORIGINAL_TEXT
        } else if kernel::reply_unit(rendered) && (structured || (kind == WORK && kernel::reply_unit(original))) {
            RENDERED_TEXT
        } else {
            0
        }
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(equal =>
        ensures equal <==> a != 0 && a == b,
    ))]
    fn same(a: u32, b: u32) -> bool {
        a != 0 && a == b
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(independent =>
        ensures independent <==> author != 0 && reviewer != 0 && author != reviewer,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_different_thread(author: u32, reviewer: u32) -> bool {
        author != 0 && reviewer != 0 && author != reviewer
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(bound =>
        ensures bound <==> request != 0 && request == received_request
            && project != 0 && project == received_project
            && message != 0 && message == received_message
            && thread != 0 && thread == received_thread,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_bind_delivery(
        request: u32,
        received_request: u32,
        project: u32,
        received_project: u32,
        message: u32,
        received_message: u32,
        thread: u32,
        received_thread: u32,
    ) -> bool {
        same(request, received_request)
            && same(project, received_project)
            && same(message, received_message)
            && same(thread, received_thread)
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(admitted =>
        ensures admitted <==> routing_phase == 3 && delivery_phase == 0 && registered
            && request != 0 && request == received_request
            && project != 0 && project == received_project
            && message != 0 && message == received_message
            && thread != 0 && thread == received_thread,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_admit_delivery(
        routing_phase: u32,
        delivery_phase: u32,
        registered: bool,
        request: u32,
        received_request: u32,
        project: u32,
        received_project: u32,
        message: u32,
        received_message: u32,
        thread: u32,
        received_thread: u32,
    ) -> bool {
        let bound = delegation_bind_delivery(
            request,
            received_request,
            project,
            received_project,
            message,
            received_message,
            thread,
            received_thread,
        );
        let routed = routing::step(routing_phase, routing::DELEGATE, registered && bound);
        delivery::step(delivery_phase, delivery::RECORD, routed == 5) != 0
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(next =>
        ensures
            next == 4 <==> (phase == 2 || phase == 5)
                && request != 0 && request == received_request
                && project != 0 && project == received_project
                && message != 0 && message == received_message
                && thread != 0 && thread == received_thread,
            next == 0 || next == 4,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_receive_delivery(
        phase: u32,
        request: u32,
        received_request: u32,
        project: u32,
        received_project: u32,
        message: u32,
        received_message: u32,
        thread: u32,
        received_thread: u32,
    ) -> u32 {
        let bound = delegation_bind_delivery(
            request,
            received_request,
            project,
            received_project,
            message,
            received_message,
            thread,
            received_thread,
        );
        let event = if phase == 5 {
            delivery::CONFIRM_RECEIVED
        } else {
            delivery::RECEIVE
        };
        delivery::step(phase, event, bound)
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(assigned =>
        ensures assigned <==> delivery_phase == 3 && decision_phase == 2
            && work_phase == 0 && !awaiting_user
            && project != 0 && project == selected_project
            && work_id != 0 && work_id == selected_work
            && thread != 0 && thread == selected_thread,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_assign_work(
        delivery_phase: u32,
        decision_phase: u32,
        work_phase: u32,
        continuation: bool,
        awaiting_user: bool,
        project: u32,
        selected_project: u32,
        work_id: u32,
        selected_work: u32,
        thread: u32,
        selected_thread: u32,
    ) -> bool {
        let bound = same(project, selected_project)
            && same(work_id, selected_work)
            && same(thread, selected_thread);
        let decision = if continuation {
            coordinator::CONTINUE
        } else {
            coordinator::ASSIGN
        };
        let handed_off = coordinator::step(
            decision_phase,
            decision,
            delivery_phase == 3 && bound && !awaiting_user,
        );
        work::step(work_phase, work::ASSIGN, handed_off == 7) != 0
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(allowed =>
        ensures allowed <==> phase == 4 && !cancelled,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_retry(phase: u32, cancelled: bool) -> bool {
        recovery::step(phase, recovery::RETRY, !cancelled) != 0
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(next =>
        ensures
            next == 0 || next == 1 || next == 2 || next == 3 || next == 5
                || next == 12 || next == 13,
            (thread == 0 || thread != action_thread || action_attempt == 0) ==> next == 0,
            (phase == 0 && (event != slot::RESERVE || action_attempt == current_attempt))
                ==> next == 0,
            (phase != 0 && (event == slot::RESERVE || current_attempt != action_attempt))
                ==> next == 0,
            next == 1 <==> thread != 0 && thread == action_thread
                && action_attempt != 0 && action_attempt == current_attempt
                && (
                    (((phase == 1 || phase == 2) && !stop_requested) || (phase == 3 && stop_requested))
                        && event == slot::SETTLED
                    || phase == 4 && event == slot::RECONCILED_SETTLED
                ),
            (stop_requested && next != 0 && next != 1) ==> next == 12 || next == 13,
            (phase == 0 && !stop_requested && thread != 0 && thread == action_thread
                && event == slot::RESERVE && action_attempt != 0 && action_attempt != current_attempt)
                ==> next == 2,
            (phase == 1 && !stop_requested && thread != 0 && thread == action_thread
                && action_attempt != 0 && action_attempt == current_attempt && event == slot::STARTED)
                ==> next == 3,
            ((phase == 1 || phase == 2) && !stop_requested && thread != 0 && thread == action_thread
                && action_attempt != 0 && action_attempt == current_attempt && event == slot::STOP)
                ==> next == 12,
            (phase == 3 && stop_requested && thread != 0 && thread == action_thread
                && action_attempt != 0 && action_attempt == current_attempt && event == slot::SETTLED)
                ==> next == 1,
            (phase == 3 && stop_requested && thread != 0 && thread == action_thread
                && action_attempt != 0 && action_attempt == current_attempt && event == slot::UNCERTAIN)
                ==> next == 13,
            (phase == 4 && !stop_requested && thread != 0 && thread == action_thread
                && action_attempt != 0 && action_attempt == current_attempt && event == slot::STOP)
                ==> next == 13,
            (phase == 4 && stop_requested && thread != 0 && thread == action_thread
                && action_attempt != 0 && action_attempt == current_attempt
                && event == slot::RECONCILED_RUNNING) ==> next == 12,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_slot(
        phase: u32,
        stop_requested: bool,
        thread: u32,
        action_thread: u32,
        current_attempt: u32,
        action_attempt: u32,
        event: u32,
    ) -> u32 {
        if !same(thread, action_thread) || action_attempt == 0 {
            return 0;
        }
        let valid_stop = match phase {
            0 | 1 | 2 => !stop_requested,
            3 => stop_requested,
            4 => true,
            _ => false,
        };
        if !valid_stop {
            return 0;
        }
        if phase == 0 {
            if event != slot::RESERVE || action_attempt == current_attempt {
                return 0;
            }
        } else if event == slot::RESERVE || current_attempt != action_attempt {
            return 0;
        }
        if phase == 4 && event == slot::STOP {
            return 13;
        }
        if event == slot::RECONCILED_STOPPING {
            return 0;
        }
        let slot_event = if event == slot::RECONCILED_RUNNING && stop_requested {
            slot::RECONCILED_STOPPING
        } else {
            event
        };
        let next = slot::step(phase, slot_event, true);
        if next == 4 || (next == 5 && stop_requested) {
            next + STOP_REQUESTED
        } else {
            next
        }
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(next =>
        ensures
            next == 0 || next == 6,
            next == 6 <==> phase == 3
                && request != 0 && request == report_request
                && work_id != 0 && work_id == report_work
                && thread != 0 && thread == report_thread
                && attempt != 0 && attempt == report_attempt
                && version != 0 && version == report_version,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_apply_instruction(
        phase: u32,
        request: u32,
        report_request: u32,
        work_id: u32,
        report_work: u32,
        thread: u32,
        report_thread: u32,
        attempt: u32,
        report_attempt: u32,
        version: u32,
        report_version: u32,
    ) -> u32 {
        let matched = same(request, report_request)
            && same(work_id, report_work)
            && same(thread, report_thread)
            && same(attempt, report_attempt)
            && same(version, report_version);
        instruction::step(phase, instruction::APPLIED, matched)
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(allowed =>
        ensures allowed <==> phase == 1
            && request != 0 && request == answer_request
            && id != 0 && id == answer_id
            && version != 0 && version == answer_version && version == current_version,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_question(
        phase: u32,
        request: u32,
        answer_request: u32,
        id: u32,
        answer_id: u32,
        version: u32,
        answer_version: u32,
        current_version: u32,
    ) -> bool {
        let matched = same(request, answer_request)
            && same(id, answer_id)
            && same(version, answer_version)
            && same(version, current_version);
        question::step(phase, question::ANSWER, matched) != 0
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(allowed =>
        ensures allowed <==>
            (scope == STOP_ALL && work == 0 || scope == STOP_REVIEWS || scope == STOP_WORK && work != 0)
            && (limit == 0 || limit == STOP_ALL && scope == STOP_ALL || limit == STOP_REVIEWS && scope == STOP_REVIEWS)
            && (target == 0 || target == work),
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_allow_stop(limit: u32, target: u32, scope: u32, work: u32) -> bool {
        let valid = (scope == STOP_ALL && work == 0)
            || scope == STOP_REVIEWS
            || (scope == STOP_WORK && work != 0);
        valid
            && (limit == 0 || (limit == STOP_ALL || limit == STOP_REVIEWS) && limit == scope)
            && (target == 0 || same(target, work))
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(wait =>
        ensures wait <==>
            project == 0 || subject_project == 0 || phase > 4
            || (project == subject_project && phase <= 2
                && (work_id == 0 || work_id == subject_work || (subject_work == 0 && !planned))),
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_waits_for_decision(
        project: u32,
        work_id: u32,
        subject_project: u32,
        subject_work: u32,
        phase: u32,
        planned: bool,
    ) -> bool {
        if project == 0 || subject_project == 0 || phase > 4 {
            return true;
        }
        let affected = work_id == 0 || work_id == subject_work || (subject_work == 0 && !planned);
        project == subject_project && phase <= 2 && affected
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(phase =>
        ensures
            phase == 1 <==> !in_scope,
            phase == 2 <==> in_scope && needs_confirmation,
            phase == 3 <==> in_scope && !needs_confirmation,
            1 <= phase <= 3,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_approval_issue(in_scope: bool, needs_confirmation: bool) -> u32 {
        let event = if !in_scope {
            approval::DENY_SCOPE
        } else if needs_confirmation {
            approval::REQUEST
        } else {
            approval::ALLOW
        };
        approval::step(0, event, true) - 1
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(allowed =>
        ensures allowed <==> phase == 3 && active && in_scope
            && request != 0 && request == run_request
            && thread != 0 && thread == run_thread
            && attempt != 0 && attempt == run_attempt
            && operation != 0 && operation == run_operation
            && target != 0 && target == run_target
            && content != 0 && content == run_content,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_approval_consume(
        phase: u32,
        active: bool,
        in_scope: bool,
        request: u32,
        run_request: u32,
        thread: u32,
        run_thread: u32,
        attempt: u32,
        run_attempt: u32,
        operation: u32,
        run_operation: u32,
        target: u32,
        run_target: u32,
        content: u32,
        run_content: u32,
    ) -> bool {
        let matched = active
            && in_scope
            && same(request, run_request)
            && same(thread, run_thread)
            && same(attempt, run_attempt)
            && same(operation, run_operation)
            && same(target, run_target)
            && same(content, run_content);
        approval::step(phase, approval::CONSUME, matched) != 0
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(next =>
        ensures
            next == 0 || next == 5,
            next == 5 <==> phase == 3 && slot_phase == 2 && recovery_phase == 0
                && turn_phase == 1 && turn != 0 && turn == active_turn
                && !stopping && in_scope && bound,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_use_operation(
        phase: u32,
        slot_phase: u32,
        recovery_phase: u32,
        turn_phase: u32,
        active_turn: u32,
        turn: u32,
        stopping: bool,
        in_scope: bool,
        bound: bool,
    ) -> u32 {
        let running = slot_phase == 2
            && recovery_phase == 0
            && !stopping
            && kernel::running(active_turn, turn_phase, turn);
        approval::step(phase, approval::CONSUME, running && in_scope && bound)
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(start =>
        ensures
            start <==> delivery_phase == 3 && work_phase == 1 && instruction_phase == 2
                && slot_phase == 1 && recovery_phase == 0 && !cancelled && !awaiting_user
                && unresolved == 0 && thread != 0 && thread == reserved_thread
                && attempt != 0 && attempt == reserved_attempt,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_start_work(
        delivery_phase: u32,
        work_phase: u32,
        instruction_phase: u32,
        slot_phase: u32,
        recovery_phase: u32,
        cancelled: bool,
        awaiting_user: bool,
        unresolved: u32,
        thread: u32,
        reserved_thread: u32,
        attempt: u32,
        reserved_attempt: u32,
    ) -> bool {
        let bound = same(thread, reserved_thread) && same(attempt, reserved_attempt);
        let eligible = delivery_phase == 3
            && recovery_phase == 0
            && !cancelled
            && !awaiting_user
            && unresolved == 0
            && bound;
        let started = slot::step(slot_phase, slot::STARTED, eligible);
        let dispatch = instruction::step(instruction_phase, instruction::DISPATCH, true);
        work::step(work_phase, work::START, started == 3 && dispatch == 2) == 3
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(next =>
        ensures
            next == 0 <==> (prefix != 1 && prefix != 2) || (required && !eligible),
            next == 1 <==> prefix == 1 && !required,
            next == 2 <==> (prefix == 1 || prefix == 2) && (!required || eligible)
                && (prefix == 2 || required),
            next <= 2,
    ))]
    fn fold(prefix: u32, required: bool, eligible: bool) -> u32 {
        if prefix != EMPTY && prefix != ALL_CURRENT {
            BLOCKED
        } else if !required {
            prefix
        } else if eligible {
            ALL_CURRENT
        } else {
            BLOCKED
        }
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(next =>
        ensures
            next <= 2,
            next == 0 <==> (prefix != 1 && prefix != 2) || (required && !(
                work_id != 0 && thread != 0 && phase == 4
                && attempt != 0 && attempt == reported_attempt
                && requested_version != 0 && requested_version == applied_version
                && (!requires_review
                    || (review_phase == 4
                        && reviewer != 0 && reviewer != thread
                        && artifact_version != 0 && artifact_version == reviewed_version))
            )),
            next == 1 <==> prefix == 1 && !required,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_fold_work(
        prefix: u32,
        required: bool,
        work_id: u32,
        thread: u32,
        phase: u32,
        attempt: u32,
        reported_attempt: u32,
        requested_version: u32,
        applied_version: u32,
        artifact_version: u32,
        requires_review: bool,
        review_phase: u32,
        reviewer: u32,
        reviewed_version: u32,
    ) -> u32 {
        let review_complete = !requires_review
            || (review_phase == 4
                && delegation_different_thread(thread, reviewer)
                && same(artifact_version, reviewed_version));
        let complete = work_id != 0
            && thread != 0
            && phase == 4
            && same(attempt, reported_attempt)
            && same(requested_version, applied_version)
            && review_complete;
        fold(prefix, required, complete)
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(next =>
        ensures
            next <= 2,
            next == 0 <==> (prefix != 1 && prefix != 2) || (required && !(
                project_id != 0 && phase == 3
                && (work_fold == 2 || (work_fold == 1 && direct != 0 && direct == current))
            )),
            next == 1 <==> prefix == 1 && !required,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_fold_project(
        prefix: u32,
        required: bool,
        project_id: u32,
        phase: u32,
        work_fold: u32,
        direct: u32,
        current: u32,
    ) -> u32 {
        let complete = project_id != 0
            && phase == 3
            && (work_fold == 2 || (work_fold == 1 && same(direct, current)));
        fold(prefix, required, complete)
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(held =>
        ensures held <==> queued != 0 || classifying != 0 || pending_target || scope_question,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_pending(
        queued: u32, classifying: u32, pending_target: bool, scope_question: bool,
    ) -> bool {
        queued != 0 || classifying != 0 || pending_target || scope_question
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(ready =>
        ensures ready <==> project_fold == 2 && queued == 0 && classifying == 0
            && !pending_target && !scope_question && !awaiting_user,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    pub(in crate::delegation) extern "C" fn delegation_ready(
        project_fold: u32,
        queued: u32,
        classifying: u32,
        pending_target: bool,
        scope_question: bool,
        awaiting_user: bool,
    ) -> bool {
        project_fold == 2 && !delegation_pending(queued, classifying, pending_target, scope_question)
            && !awaiting_user
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(next =>
        ensures
            next == 0 || next == 5 || next == 7 || next == 9,
            next == 5 ==> kind == 1,
            next == 7 ==> kind == 2,
            next == 9 ==> kind == 3,
            next != 0 <==> delivery_phase == 5 && !published && kernel::visible(witness)
            && queued == 0 && classifying == 0 && !pending_target && !scope_question
            && request != 0 && request == sent_request
            && thread != 0 && thread == sent_thread
            && message != 0 && message == sent_message
            && report_id != 0 && report_id == sent_report
            && targets != 0 && targets == sent_targets
            && version != 0 && version == sent_version && version == current_version
            && (
                (kind == 1 && aggregate_phase == 3
                    && project_fold == 2 && !awaiting_user)
                || (kind == 2 && aggregate_phase == 6)
                || (kind == 3 && aggregate_phase == 8)
            ),
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_publish(
        delivery_phase: u32,
        aggregate_phase: u32,
        kind: u32,
        published: bool,
        project_fold: u32,
        queued: u32,
        classifying: u32,
        pending_target: bool,
        scope_question: bool,
        awaiting_user: bool,
        request: u32,
        sent_request: u32,
        thread: u32,
        sent_thread: u32,
        message: u32,
        sent_message: u32,
        report_id: u32,
        sent_report: u32,
        targets: u32,
        sent_targets: u32,
        version: u32,
        sent_version: u32,
        current_version: u32,
        witness: u32,
    ) -> u32 {
        let bound = same(request, sent_request)
            && same(thread, sent_thread)
            && same(message, sent_message)
            && same(report_id, sent_report)
            && same(targets, sent_targets)
            && same(version, sent_version)
            && same(version, current_version);
        let outcome = match kind {
            SUCCESS => {
                let ready = delegation_ready(
                    project_fold, queued, classifying, pending_target, scope_question, awaiting_user,
                );
                aggregate::step(aggregate_phase, aggregate::PUBLISH, ready)
            }
            FAILURE if aggregate_phase == FAILED_AGGREGATE => FAILED_AGGREGATE + 1,
            CANCELLED if aggregate_phase == STOPPED_AGGREGATE => STOPPED_AGGREGATE + 1,
            _ => 0,
        };
        let delivered = report::step(
            delivery_phase,
            report::COMMIT,
            bound && !published && kernel::reply_unit(witness) && outcome != 0
                && !delegation_pending(queued, classifying, pending_target, scope_question),
        );
        if delivered == 7 {
            outcome
        } else {
            0
        }
    }

    #[cfg_attr(verus_keep_ghost, verus_spec(next =>
        ensures
            (delivery_phase != 6 || report_id == 0 || report_id != action_report) ==> next == 0,
            (phase < 2 || phase > 4 || (phase == 4 && current_hold == 0)) ==> next == 0,
            next != 0 && event == handling::READ ==> !read && next == phase + 9,
            next != 0 && event != handling::READ ==> (next >= 8 <==> read),
            next != 0 && event == handling::HOLD
                ==> phase == 2 && action_hold != 0 && action_hold != current_hold,
            next != 0 && event == handling::EXPIRE
                ==> phase == 4 && (next % 8 == 3 <==> action_hold != 0 && action_hold == current_hold),
            delivery_phase == 6 && phase == 4 && current_hold != 0 && report_id != 0 && report_id == action_report
                && action_hold != 0 && action_hold == current_hold && event == handling::EXPIRE
                ==> next % 8 == 3,
            delivery_phase == 6 && phase == 4 && current_hold != 0 && report_id != 0 && report_id == action_report
                && (action_hold == 0 || action_hold != current_hold) && event == handling::EXPIRE
                ==> next % 8 == 5,
    ))]
    #[cfg_attr(target_arch = "wasm32", no_mangle)]
    extern "C" fn delegation_handling(
        delivery_phase: u32,
        phase: u32,
        read: bool,
        report_id: u32,
        action_report: u32,
        current_hold: u32,
        action_hold: u32,
        event: u32,
    ) -> u32 {
        if delivery_phase != 6
            || !same(report_id, action_report)
            || phase < 2
            || phase > 4
            || (phase == 4 && current_hold == 0)
        {
            return 0;
        }
        if event == handling::READ {
            let read_phase = if read { 1 } else { 0 };
            let marked = handling::step(read_phase, event, true);
            return if marked == 0 {
                0
            } else {
                phase + 1 + READ_FLAG
            };
        }
        if event == handling::STALE_EXPIRY {
            return 0;
        }
        let handling_event = if event == handling::EXPIRE && !same(current_hold, action_hold) {
            handling::STALE_EXPIRY
        } else {
            event
        };
        let new_hold = action_hold != 0 && action_hold != current_hold;
        let permitted = handling_event != handling::HOLD || new_hold;
        let next = handling::step(phase, handling_event, permitted);
        if next != 0 && read {
            next + READ_FLAG
        } else {
            next
        }
    }

    #[cfg(verus_keep_ghost)]
    verus! {
        fn structured_owner_receipt(id: u32, kind: u32, original: u32, fallback: u32)
            requires id != 0, kind == DELEGATE || kind == CHANGE || kind == PLAN, kernel::visible(fallback),
        {
            let receipt = delegation_owner_reply(kind, original, fallback);
            assert(kernel::visible(original) ==> receipt == ORIGINAL_TEXT);
            assert(!kernel::visible(original) ==> receipt == RENDERED_TEXT);
            let body = if receipt == ORIGINAL_TEXT { original } else { fallback };
            kernel::complete_visible_turn(id, body);
            let missing = delegation_owner_reply(kind, 0, 0);
            assert(missing == 0);
        }

        fn no_stale_success(request: u32, origin: u32, message: u32, report_id: u32,
                            targets: u32, version: u32, correction: u32,
                            author: u32, reviewer: u32, attempt: u32)
            requires request > 0, origin > 0, message > 0, report_id > 0,
                targets > 0, version > 0, correction > version,
                author > 0, reviewer > 0, author != reviewer, attempt > 0,
        {
            let observed = delegation_apply_instruction(3,request,request,1,1,author,author,
                                                         attempt,attempt,version,version);
            assert(observed == 6);
            let verified = delegation_fold_work(1,true,1,author,4,attempt,attempt,version,version,
                                                 version,true,4,reviewer,version);
            let eligible = delegation_fold_project(1,true,1,3,verified,0,0);
            let ready = delegation_ready(eligible,0,0,false,false,false);
            assert(ready);
            let old = delegation_fold_work(1,true,1,author,4,attempt,attempt,correction,version,
                                            version,true,4,reviewer,version);
            let old_review = delegation_fold_work(1,true,1,author,4,attempt,attempt,correction,correction,
                                                   correction,true,4,reviewer,version);
            assert(old == 0 && old_review == 0);
            let blocked = delegation_fold_project(1,true,1,3,old,0,0);
            let more = delegation_fold_project(blocked,true,2,3,verified,0,0);
            let cannot_override = delegation_ready(more,0,0,false,false,false);
            assert(!cannot_override);
            let pending = delegation_publish(5,3,1,false,eligible,1,0,false,false,false,request,request,origin,origin,
                message,message,report_id,report_id,targets,targets,version,version,version,66);
            let stale = delegation_publish(5,3,1,false,eligible,0,0,false,false,false,request,request,origin,origin,
                message,message,report_id,report_id,targets,targets,version,version,correction,1);
            let blank = delegation_publish(5,3,1,false,eligible,0,0,false,false,false,request,request,origin,origin,
                message,message,report_id,report_id,targets,targets,version,version,version,0);
            assert(pending == 0 && stale == 0 && blank == 0);
            let accepted = delegation_publish(5,3,1,false,eligible,0,0,false,false,false,request,request,origin,origin,
                message,message,report_id,report_id,targets,targets,version,version,version,66);
            let repeated = delegation_publish(6,accepted-1,1,true,eligible,0,0,false,false,false,request,request,origin,origin,
                message,message,report_id,report_id,targets,targets,version,version,version,66);
            assert(accepted == 5 && repeated == 0);
        }

        fn cancellation_fences_retry(thread:u32, first:u32, second:u32)
            requires thread > 0, first > 0, second > 0, first != second,
        {
            let reserve = delegation_slot(0,false,thread,thread,0,first,slot::RESERVE);
            let run = delegation_slot(reserve-1,false,thread,thread,first,first,slot::STARTED);
            let stop = delegation_slot(run-1,false,thread,thread,first,first,slot::STOP);
            let lost = delegation_slot(stop-9,true,thread,thread,first,first,slot::UNCERTAIN);
            let check = delegation_slot(lost-9,true,thread,thread,first,first,slot::RECONCILED_RUNNING);
            assert(stop == 12 && lost == 13 && check == 12);
            let denied = delegation_slot(check-9,true,thread,thread,first,second,slot::RESERVE);
            let retry = delegation_retry(4,true);
            let launch = delegation_start_work(3,1,2,1,0,true,false,0,thread,thread,second,second);
            assert(denied == 0 && !retry && !launch);
            let released = delegation_slot(check-9,true,thread,thread,first,first,slot::SETTLED);
            let other = delegation_slot(released-1,false,thread,thread,first,second,slot::RESERVE);
            let late = delegation_slot(other-1,false,thread,thread,second,first,slot::SETTLED);
            assert(other == 2 && late == 0);
        }

        fn review_stop_keeps_author_and_other_reviews(a:u32, b:u32)
            requires a > 0, b > 0, a != b,
        {
            let review = delegation_allow_stop(STOP_REVIEWS, a, STOP_REVIEWS, a);
            let other = delegation_allow_stop(STOP_REVIEWS, a, STOP_REVIEWS, b);
            let author = delegation_allow_stop(STOP_REVIEWS, a, STOP_WORK, a);
            let all = delegation_allow_stop(STOP_REVIEWS, 0, STOP_ALL, 0);
            assert(review && !other && !author && !all);
            let author_starts = delegation_start_work(3,1,2,1,0,author,false,0,a,a,b,b);
            let no_retry = delegation_retry(4,review);
            assert(author_starts && !no_retry);
        }

        fn only_affected_work_waits(project:u32, a:u32, b:u32, turn:u32)
            requires project > 0, a > 0, b > 0, a != b, turn > 0,
        {
            let hold = delegation_waits_for_decision(project,a,project,a,1,false);
            let answer = delegation_waits_for_decision(project,a,project,a,2,false);
            let sibling = delegation_waits_for_decision(project,b,project,a,1,false);
            let not_assigned = delegation_waits_for_decision(project,b,project,0,1,true);
            let applied = delegation_waits_for_decision(project,a,project,a,3,false);
            assert(hold && answer && !sibling && !not_assigned && !applied);
            let grant = delegation_approval_issue(true,false);
            let blocked = delegation_use_operation(grant,2,0,1,turn,turn,false,!answer,true);
            let allowed = delegation_use_operation(grant,2,0,1,turn,turn,false,!sibling,true);
            let no_final = delegation_ready(2,0,0,false,false,hold);
            assert(blocked == 0 && allowed == 5 && !no_final);
        }

        fn answer_cannot_grant_operation(request:u32, id:u32, version:u32, turn:u32)
            requires request > 0, id > 0, version > 0, turn > 0,
        {
            let answer = delegation_question(1,request,request,id,id,version,version,version);
            let waiting = delegation_approval_issue(true,true);
            let denied = delegation_use_operation(waiting,2,0,1,turn,turn,false,true,answer);
            assert(answer && waiting == 2 && denied == 0);
            let grant = approval::step(waiting,approval::GRANT,true);
            let consumed = delegation_use_operation(grant-1,2,0,1,turn,turn,false,true,true);
            let twice = delegation_use_operation(consumed-1,2,0,1,turn,turn,false,true,true);
            let stopped = delegation_use_operation(grant-1,3,1,1,turn,turn,true,true,true);
            let revoked = delegation_use_operation(grant-1,2,0,1,turn,turn,false,false,true);
            assert(consumed == 5 && twice == 0 && stopped == 0 && revoked == 0);
        }
    }
}
