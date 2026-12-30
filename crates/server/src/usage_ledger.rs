//! Session-scoped model-call accounting. Administrative connection validation
//! and hosted web capability probes have no session owner and are intentionally
//! outside this ledger.

mod journal;
mod projection;
mod summary;
mod totals;

use chrono::Utc;
use devo_core::SessionId;
use devo_core::TurnId;
use devo_protocol::ModelRequest;
use devo_protocol::ModelResponse;
use devo_protocol::StreamEvent;
use devo_protocol::Usage;
use devo_protocol::native::model::ModelBinding;
use devo_protocol::native::usage::{
    SessionUsage, TokenUsage, TurnUsage, UsageAttribution, UsageCallOutcome, UsagePurpose,
    UsageRecord,
};
use std::pin::Pin;
use std::sync::Arc;
use std::task::Context;
use std::task::Poll;
use tracing::Instrument;
use tracing::warn;
use uuid::Uuid;

use anyhow::Result;
use async_trait::async_trait;
use devo_provider::ModelProviderSDK;
use futures::Stream;

use crate::db::Database;
use crate::persistence::RolloutStore;

#[derive(Clone)]
pub(crate) struct UsageLedger {
    rollout_store: RolloutStore,
    db: Arc<Database>,
    state: Arc<std::sync::Mutex<LedgerState>>,
    updates: Arc<std::sync::Mutex<Option<tokio::sync::mpsc::UnboundedSender<SessionId>>>>,
}

#[derive(Default)]
struct LedgerState {
    projection: projection::Projection,
    ephemeral: std::collections::HashSet<SessionId>,
    loaded_paths: std::collections::HashMap<std::path::PathBuf, journal::JournalCursor>,
}

/// A session-owned model call, with purpose and attribution scope encoded
/// together so callers cannot pass an ambiguous optional turn id.
#[derive(Clone)]
pub(crate) enum MeteredCall {
    TurnQuery {
        session_id: SessionId,
        turn_id: TurnId,
    },
    AutoReview {
        session_id: SessionId,
        turn_id: TurnId,
    },
    Compaction {
        session_id: SessionId,
        turn_id: TurnId,
    },
    TitleGeneration {
        session_id: SessionId,
    },
    Refine {
        session_id: SessionId,
    },
    PythonCellWatch {
        session_id: SessionId,
        turn_id: TurnId,
    },
}

impl MeteredCall {
    fn session_id(&self) -> SessionId {
        match self {
            Self::TurnQuery { session_id, .. }
            | Self::AutoReview { session_id, .. }
            | Self::Compaction { session_id, .. }
            | Self::TitleGeneration { session_id }
            | Self::Refine { session_id }
            | Self::PythonCellWatch { session_id, .. } => *session_id,
        }
    }

    fn turn_id(&self) -> Option<TurnId> {
        match self {
            Self::TurnQuery { turn_id, .. }
            | Self::AutoReview { turn_id, .. }
            | Self::Compaction { turn_id, .. }
            | Self::PythonCellWatch { turn_id, .. } => Some(*turn_id),
            Self::TitleGeneration { .. } | Self::Refine { .. } => None,
        }
    }

    fn purpose(&self) -> UsagePurpose {
        match self {
            Self::TurnQuery { .. } => UsagePurpose::TurnQuery,
            Self::AutoReview { .. } => UsagePurpose::AutoReview,
            Self::Compaction { .. } => UsagePurpose::Compaction,
            Self::TitleGeneration { .. } => UsagePurpose::TitleGeneration,
            Self::Refine { .. } => UsagePurpose::Refine,
            Self::PythonCellWatch { .. } => UsagePurpose::PythonCellWatch,
        }
    }
}

impl UsageLedger {
    pub(crate) fn new(rollout_store: RolloutStore, db: Arc<Database>) -> Self {
        Self {
            rollout_store,
            db,
            state: Default::default(),
            updates: Default::default(),
        }
    }

    pub(crate) fn metered_provider(
        &self,
        provider: Arc<dyn ModelProviderSDK>,
        call: MeteredCall,
    ) -> Arc<MeteredProvider> {
        Arc::new(MeteredProvider {
            provider,
            ledger: self.clone(),
            context: RuntimeCallContext::new(call),
        })
    }

    pub(crate) fn set_updates(&self, sender: tokio::sync::mpsc::UnboundedSender<SessionId>) {
        *self.updates.lock().expect("usage updates lock") = Some(sender);
    }

    /// Reuse unchanged journals, and replay appended records after another process
    /// releases its writer lease. Shared journals provide all descendant
    /// records; the index also finds pre-upgrade independent child journals.
    pub(crate) fn load_session(&self, session_id: SessionId) -> Result<()> {
        let mut state = self.state.lock().expect("usage ledger lock");
        let mut paths = std::collections::BTreeSet::new();
        for source in self.db.usage_sources(session_id)? {
            state
                .projection
                .register_session(source.id, source.parent, source.updated_at);
            if let Some(path) = source.rollout_path {
                paths.insert(path);
            }
        }
        // A root and all its modern descendants share one physical journal.
        // Register every owner above, then open each journal only once.
        for path in paths {
            let mut cursor = state.loaded_paths.remove(&path).unwrap_or_default();
            let replay = cursor.read_indexed(&path, Some(&self.rollout_store), |line| {
                state.projection.observe(line);
            });
            state.loaded_paths.insert(path, cursor);
            replay?;
        }
        Ok(())
    }

    pub(crate) fn initialize_session(
        &self,
        summary: &crate::runtime_session_summary::RuntimeSessionSummary,
    ) -> Result<()> {
        self.load_session(summary.session_id())?;
        let mut state = self.state.lock().expect("usage ledger lock");
        state.projection.register_session(
            summary.session_id(),
            summary.parent_session_id(),
            summary.native.usage.updated_at,
        );
        if summary.ephemeral {
            state.ephemeral.insert(summary.session_id());
        }
        Ok(())
    }

    pub(crate) fn register_owner(&self, child: SessionId, owner: UsageAttribution) {
        self.state
            .lock()
            .expect("usage ledger lock")
            .projection
            .register_owner(child, owner);
    }

    pub(crate) fn session_usage(&self, session_id: SessionId) -> Option<SessionUsage> {
        self.state
            .lock()
            .expect("usage ledger lock")
            .projection
            .session(session_id)
    }

    pub(crate) fn turn_usage(&self, session_id: SessionId, turn_id: TurnId) -> TurnUsage {
        self.state
            .lock()
            .expect("usage ledger lock")
            .projection
            .turn(session_id, turn_id)
    }

    #[cfg(test)]
    pub(crate) fn query_after_context_checkpoint(&self, session_id: SessionId) -> bool {
        self.state
            .lock()
            .expect("usage ledger lock")
            .projection
            .query_after_context_checkpoint(session_id)
    }

    #[cfg(test)]
    pub(crate) fn latest_input(&self, session_id: SessionId) -> Option<u64> {
        self.state
            .lock()
            .expect("usage ledger lock")
            .projection
            .latest_input(session_id)
    }

    pub(crate) fn latest_query(&self, session_id: SessionId) -> Option<TurnUsage> {
        self.state
            .lock()
            .expect("usage ledger lock")
            .projection
            .latest_query(session_id)
    }

    pub(crate) fn affected_sessions(&self, session_id: SessionId) -> Vec<SessionId> {
        self.state
            .lock()
            .expect("usage ledger lock")
            .projection
            .ancestors(session_id)
    }

    fn record(
        &self,
        call_id: &str,
        context: &RuntimeCallContext,
        model: &ModelBinding,
        outcome: UsageCallOutcome,
        usage: Option<&Usage>,
    ) -> Result<()> {
        let session_id = context.call.session_id();
        self.load_session(session_id)?;
        let record = UsageRecord {
            call_id: call_id.to_owned(),
            session_id,
            turn_id: context.call.turn_id(),
            parent: context.parent.clone(),
            purpose: context.call.purpose(),
            model: model.clone(),
            outcome,
            usage: usage.filter(|usage| usage.is_reported()).map(token_usage),
            estimated_cost: None,
            recorded_at: Utc::now(),
        };
        let index = self.db.get_session_index(&session_id)?;
        if let Some(path) = index.as_ref().and_then(|index| index.rollout_path.as_ref()) {
            self.rollout_store
                .append_usage_record(path, session_id, record.clone())?;
        } else if !index.is_some_and(|index| index.session.ephemeral)
            && !self
                .state
                .lock()
                .expect("usage ledger lock")
                .ephemeral
                .contains(&session_id)
        {
            anyhow::bail!("cannot persist model-call usage: session {session_id} has no journal");
        }
        self.state
            .lock()
            .expect("usage ledger lock")
            .projection
            .record(record);
        if let Some(sender) = self.updates.lock().expect("usage updates lock").as_ref() {
            let _ = sender.send(session_id);
        }
        Ok(())
    }
}

#[derive(Clone)]
struct RuntimeCallContext {
    call: MeteredCall,
    parent: Option<UsageAttribution>,
}

impl RuntimeCallContext {
    fn new(call: MeteredCall) -> Self {
        Self { parent: None, call }
    }
}

fn model_binding(provider_name: &str, request: &ModelRequest) -> ModelBinding {
    ModelBinding {
        provider: provider_name.to_owned(),
        model: request.model.clone(),
        variant: None,
        reasoning_effort: request.reasoning_effort,
    }
}

fn token_usage(usage: &Usage) -> TokenUsage {
    TokenUsage {
        unreported_fields: usage.unreported_fields.clone(),
        total_tokens: usage.total_tokens.map(|total| total as u64),
        input_tokens: usage.input_tokens as u64,
        output_tokens: usage.output_tokens as u64,
        reasoning_tokens: usage.reasoning_output_tokens.unwrap_or(0) as u64,
        cache_read_input_tokens: usage.cache_read_input_tokens.unwrap_or(0) as u64,
        cache_creation_input_tokens: usage.cache_creation_input_tokens.unwrap_or(0) as u64,
    }
}

pub(crate) struct MeteredProvider {
    provider: Arc<dyn ModelProviderSDK>,
    ledger: UsageLedger,
    context: RuntimeCallContext,
}

#[async_trait]
impl ModelProviderSDK for MeteredProvider {
    fn prompt_cache_backend(&self) -> Option<&Arc<dyn ModelProviderSDK>> {
        Some(
            self.provider
                .prompt_cache_backend()
                .unwrap_or(&self.provider),
        )
    }

    async fn completion(&self, request: ModelRequest) -> Result<ModelResponse> {
        let mut attempt = CallAttemptGuard::new(
            self.ledger.clone(),
            self.context.clone(),
            self.provider.name(),
            &request,
        );
        let samples = attempt.last_usage.clone();
        let observer = Arc::new(move |usage: &Usage| {
            if usage.is_trusted_stream_sample() {
                *samples.lock().expect("usage sample lock") = Some(usage.clone());
            }
        });
        match self
            .provider
            .completion_with_usage_observer(request, observer)
            .instrument(attempt.span.clone())
            .await
        {
            Ok(mut response) => {
                attempt.finish(AttemptEnd::Succeeded(&mut response.usage))?;
                Ok(response)
            }
            Err(error) => {
                attempt.finish(AttemptEnd::Failed)?;
                Err(error)
            }
        }
    }

    async fn completion_stream(
        &self,
        request: ModelRequest,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<StreamEvent>> + Send>>> {
        let mut attempt = CallAttemptGuard::new(
            self.ledger.clone(),
            self.context.clone(),
            self.provider.name(),
            &request,
        );
        match self
            .provider
            .completion_stream(request)
            .instrument(attempt.span.clone())
            .await
        {
            Ok(inner) => Ok(Box::pin(MeteredStream { inner, attempt })),
            Err(error) => {
                attempt.finish(AttemptEnd::Failed)?;
                Err(error)
            }
        }
    }

    fn name(&self) -> &str {
        self.provider.name()
    }
}

enum AttemptEnd<'a> {
    Succeeded(&'a mut Usage),
    Failed,
    Cancelled,
}

struct CallAttemptGuard {
    ledger: UsageLedger,
    context: RuntimeCallContext,
    model: ModelBinding,
    terminal: bool,
    call_id: String,
    span: tracing::Span,
    last_usage: Arc<std::sync::Mutex<Option<Usage>>>,
}

impl CallAttemptGuard {
    fn new(
        ledger: UsageLedger,
        context: RuntimeCallContext,
        provider_name: &str,
        request: &ModelRequest,
    ) -> Self {
        let mut context = context;
        context.parent = ledger
            .state
            .lock()
            .expect("usage ledger lock")
            .projection
            .owner_for_call(context.call.session_id(), context.call.turn_id());
        let call_id = Uuid::now_v7().to_string();
        // Reuse the journal's identity; never attach request/response bodies or
        // provider configuration (which can contain credentials) to diagnostics.
        let span = tracing::info_span!(
            "model_call",
            %call_id,
            session_id = %context.call.session_id(),
            turn_id = tracing::field::Empty,
            purpose = ?context.call.purpose(),
            provider = %provider_name,
            model = %request.model,
        );
        if let Some(turn_id) = context.call.turn_id() {
            span.record("turn_id", tracing::field::display(turn_id));
        }
        tracing::debug!(parent: &span, "model call started");
        Self {
            ledger,
            context,
            model: model_binding(provider_name, request),
            terminal: false,
            call_id,
            span,
            last_usage: Default::default(),
        }
    }

    fn finish(&mut self, end: AttemptEnd<'_>) -> Result<()> {
        if self.terminal {
            return Ok(());
        }
        self.terminal = true;
        let sample = self.last_usage.lock().expect("usage sample lock").take();
        let (outcome, usage) = match end {
            AttemptEnd::Succeeded(final_usage) => {
                // Keep the terminal response and the journal in sync. Even a
                // reported zero takes precedence over an earlier sample.
                if !final_usage.is_reported()
                    && let Some(sample) = sample
                {
                    *final_usage = sample;
                }
                (UsageCallOutcome::Succeeded, Some(&*final_usage))
            }
            AttemptEnd::Failed => (UsageCallOutcome::Failed, sample.as_ref()),
            AttemptEnd::Cancelled => (UsageCallOutcome::Cancelled, sample.as_ref()),
        };
        tracing::debug!(parent: &self.span, ?outcome, "model call finished");
        self.ledger
            .record(&self.call_id, &self.context, &self.model, outcome, usage)
            .map_err(|error| {
                anyhow::Error::new(devo_core::durable_execution::ModelCallPersistenceError(
                    error,
                ))
            })
    }
}

impl Drop for CallAttemptGuard {
    fn drop(&mut self) {
        if let Err(error) = self.finish(AttemptEnd::Cancelled) {
            warn!(parent: &self.span, %error, "failed to persist cancelled model-call usage");
        }
    }
}

struct MeteredStream {
    inner: Pin<Box<dyn Stream<Item = Result<StreamEvent>> + Send>>,
    attempt: CallAttemptGuard,
}

impl Stream for MeteredStream {
    type Item = Result<StreamEvent>;

    fn poll_next(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        // Enter only for this synchronous poll, never across an await/yield.
        let _guard = self.attempt.span.clone().entered();
        let mut item = self.inner.as_mut().poll_next(context);
        let result = match &mut item {
            Poll::Ready(Some(Ok(StreamEvent::UsageDelta(usage))))
                if usage.is_trusted_stream_sample() =>
            {
                // Initial all-zero stream counters are provisional, not a
                // measured zero. Do not promote them to terminal usage when
                // the stream ends without an explicit final sample. Nonzero
                // partial/cache/reasoning counters remain valid for accounting.
                *self.attempt.last_usage.lock().expect("usage sample lock") = Some(usage.clone());
                Ok(())
            }
            Poll::Ready(Some(Ok(StreamEvent::MessageDone { response }))) => self
                .attempt
                .finish(AttemptEnd::Succeeded(&mut response.usage)),
            Poll::Ready(Some(Err(_))) | Poll::Ready(None) => {
                self.attempt.finish(AttemptEnd::Failed)
            }
            Poll::Pending | Poll::Ready(Some(Ok(_))) => Ok(()),
        };
        if let Err(error) = result {
            return Poll::Ready(Some(Err(error)));
        }
        item
    }
}

#[cfg(test)]
mod load_tests;
#[cfg(test)]
mod tests;
