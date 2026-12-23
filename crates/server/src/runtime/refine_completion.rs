//! Completion and bounded format recovery shared by both refinement planning passes.

use super::{PendingRefine, REFINE_AUX_TIMEOUT, RefineProposal, parse_refine_proposal_text};
use devo_protocol::{ModelRequest, ResponseContent, StopReason};
use devo_provider::{ModelProviderSDK, error::ProviderError};

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub(super) enum PlanReplyError {
    #[error("the model returned no plan text")]
    Empty,
    #[error("the model returned an invalid JSON proposal (expected an edits array)")]
    Format,
    #[error("the model reached its output limit before finishing the proposal")]
    Truncated,
    #[error("the proposal contained an unsupported operation, entry kind or missing edit data")]
    InvalidEdit,
    #[error("the proposal attempted to edit the immutable base prompt")]
    Immutable,
}

pub(super) async fn complete_plan(
    provider: &dyn ModelProviderSDK,
    mut request: ModelRequest,
    pending: &PendingRefine,
    output_limit: usize,
) -> Result<RefineProposal, String> {
    let deadline = tokio::time::Instant::now() + REFINE_AUX_TIMEOUT;
    let mut may_retry = !pending.autonomous;
    loop {
        let response = tokio::time::timeout_at(deadline, provider.completion(request.clone()))
            .await
            .map_err(|_| {
                format!(
                    "the planner timed out after {} seconds",
                    REFINE_AUX_TIMEOUT.as_secs()
                )
            })?
            .map_err(|error| {
                let code = error
                    .downcast_ref::<ProviderError>()
                    .map(ProviderError::error_code);
                let hint = devo_provider::recovery_hint_for_anyhow(&error);
                format!(
                    "provider request failed ({}). {}",
                    code.unwrap_or("PROVIDER_ERROR"),
                    hint.as_deref()
                        .unwrap_or("Check the session model and provider settings.")
                )
            })?;
        let plan = if response.stop_reason == Some(StopReason::MaxTokens) {
            Err(PlanReplyError::Truncated)
        } else {
            let mut text = String::new();
            for block in response.content {
                if let ResponseContent::Text(part) = block {
                    text.push_str(&part);
                }
            }
            parse_refine_proposal_text(pending, &text)
        };
        let error = match plan {
            Ok(proposal) => return Ok(proposal),
            Err(error) => error,
        };
        if !may_retry {
            return Err(error.to_string());
        }
        match error {
            PlanReplyError::Empty | PlanReplyError::Format => {}
            PlanReplyError::Truncated if request.max_tokens < output_limit => {
                request.max_tokens = (request.max_tokens * 2).min(output_limit);
            }
            PlanReplyError::Truncated | PlanReplyError::InvalidEdit | PlanReplyError::Immutable => {
                return Err(error.to_string());
            }
        }
        tracing::debug!(proposal_id = %pending.proposal_id, %error, "retrying refinement plan");
        may_retry = false;
        request.system.get_or_insert_default().push_str(
            " The previous reply was incomplete or malformed. Return one concise JSON proposal with an explicit edits array. Use an empty array when no edits are justified.",
        );
    }
}
