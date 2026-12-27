//! Stable page boundaries even when a late item revision reuses its seq.
//! The optional occurrence counts earlier rows with the same sequence.
#[derive(Clone, Copy)]
pub(crate) enum HistoryCursor {
    First,
    Tail,
    After(u64, u64),
    Before(u64, u64),
}

impl HistoryCursor {
    pub(crate) fn parse(value: Option<&str>) -> Result<Self, String> {
        let Some(value) = value else {
            return Ok(Self::First);
        };
        if value == "tail" {
            return Ok(Self::Tail);
        }
        let position = value.strip_prefix("before:").unwrap_or(value);
        let (seq, rank) = position.split_once(':').unwrap_or((position, "0"));
        let invalid = || "malformed cursor".to_string();
        let seq = seq.parse().map_err(|_| invalid())?;
        let rank = rank.parse().map_err(|_| invalid())?;
        Ok(if value.starts_with("before:") {
            Self::Before(seq, rank)
        } else {
            Self::After(seq, rank)
        })
    }

    pub(crate) fn reverse(self) -> bool {
        matches!(self, Self::Tail | Self::Before(..))
    }

    pub(crate) fn next(self, seq: u64, rank: u64) -> String {
        let prefix = if self.reverse() { "before:" } else { "" };
        if rank == 0 {
            format!("{prefix}{seq}")
        } else {
            format!("{prefix}{seq}:{rank}")
        }
    }
}
