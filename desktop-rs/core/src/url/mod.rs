//! Website (URL) tracking — see URL_TRACKING_CONTEXT.md for the invariants
//! (no extension, no debug port, no history files; the engine stays pure;
//! platform work only in side-car resolver processes; every reading
//! carries `source` and `confidence`; private URLs never stored).

pub mod a11y_diagnosis;
pub mod capture;
pub mod darwin;
pub mod engine;
pub mod normalize;
pub mod protocol;
pub mod resolver;
pub mod sidecar;
pub mod store;

use serde::{Deserialize, Serialize};

pub use protocol::{Confidence, Source};

/// Five minutes of ACTIVE time before a long read is published.
pub const DEFAULT_SEGMENT_FLUSH_MS: i64 = 5 * 60_000;

/// The pinned data model (URL_TRACKING_CONTEXT.md "Core data model").
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UrlSession {
    /// Client-generated: the idempotency key for sync.
    pub id: String,
    pub url: String,
    pub host: String,
    pub path: Option<String>,
    pub title: Option<String>,
    pub browser: String,
    pub private: Option<bool>,
    pub device_id: String,
    /// Wall clock, ms.
    pub started_at: i64,
    pub ended_at: Option<i64>,
    /// Accumulated, NOT ended_at - started_at. Whole milliseconds: a
    /// fractional value failed the backend's @IsInt and nothing uploaded.
    pub active_ms: i64,
    pub tz_offset_min: i32,
    pub source: Source,
    pub confidence: Confidence,
}
