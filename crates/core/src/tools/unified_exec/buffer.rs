const HEAD_LIMIT: usize = 512 * 1024;
const TAIL_LIMIT: usize = 512 * 1024;

pub struct HeadTailBuffer {
    head: Vec<u8>,
    tail: Vec<u8>,
    tail_start: usize,
    tail_len: usize,
    total: usize,
    dropped: bool,
    head_limit: usize,
    tail_limit: usize,
}

impl HeadTailBuffer {
    pub fn new() -> Self {
        HeadTailBuffer {
            head: Vec::new(),
            tail: Vec::new(),
            tail_start: 0,
            tail_len: 0,
            total: 0,
            dropped: false,
            head_limit: HEAD_LIMIT,
            tail_limit: TAIL_LIMIT,
        }
    }

    pub fn push(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        self.total += bytes.len();

        if self.head.len() < self.head_limit {
            let space = self.head_limit - self.head.len();
            let take = bytes.len().min(space);
            self.head.extend_from_slice(&bytes[..take]);

            if take < bytes.len() {
                self.dropped = true;
                self.push_tail(&bytes[take..]);
            }
        } else {
            self.dropped = true;
            self.push_tail(bytes);
        }
    }

    pub fn collect(&self) -> String {
        let mut result = String::with_capacity(self.head.len() + self.tail.len() + 100);

        // SAFETY: head bytes are from PTY output, lossy conversion is acceptable
        let head_str = String::from_utf8_lossy(&self.head);
        result.push_str(&head_str);

        self.push_tail_lossy_to_string(&mut result);

        result
    }

    /// Collect raw bytes (for when callers need `Vec<u8>` directly)
    pub fn collect_bytes(&self) -> Vec<u8> {
        let mut result = Vec::with_capacity(self.head.len() + self.tail_len);
        result.extend_from_slice(&self.head);
        self.extend_with_tail(&mut result);
        result
    }

    pub fn drain_collect_bytes(&mut self) -> Vec<u8> {
        let result = self.collect_bytes();
        self.head.clear();
        self.tail.clear();
        self.tail_start = 0;
        self.tail_len = 0;
        self.total = 0;
        self.dropped = false;
        result
    }

    pub fn total(&self) -> usize {
        self.total
    }

    pub fn truncated(&self) -> bool {
        self.dropped
    }

    fn push_tail(&mut self, bytes: &[u8]) {
        if bytes.is_empty() || self.tail_limit == 0 {
            return;
        }

        if bytes.len() >= self.tail_limit {
            self.tail.clear();
            self.tail
                .extend_from_slice(&bytes[bytes.len() - self.tail_limit..]);
            self.tail_start = 0;
            self.tail_len = self.tail_limit;
            return;
        }

        if self.tail.len() < self.tail_limit {
            let available = self.tail_limit - self.tail.len();
            let take = bytes.len().min(available);
            self.tail.extend_from_slice(&bytes[..take]);
            self.tail_len += take;
            if take == bytes.len() {
                return;
            }
            self.push_tail(&bytes[take..]);
            return;
        }

        let first = bytes.len().min(self.tail_limit - self.tail_start);
        self.tail[self.tail_start..self.tail_start + first].copy_from_slice(&bytes[..first]);
        if first < bytes.len() {
            self.tail[..bytes.len() - first].copy_from_slice(&bytes[first..]);
        }
        self.tail_start = (self.tail_start + bytes.len()) % self.tail_limit;
        self.tail_len = self.tail_limit;
    }

    fn extend_with_tail(&self, out: &mut Vec<u8>) {
        if self.tail_len == 0 {
            return;
        }
        if self.tail_len < self.tail_limit || self.tail_start == 0 {
            out.extend_from_slice(&self.tail[..self.tail_len]);
            return;
        }
        out.extend_from_slice(&self.tail[self.tail_start..]);
        out.extend_from_slice(&self.tail[..self.tail_start]);
    }

    fn push_tail_lossy_to_string(&self, out: &mut String) {
        if self.tail_len == 0 {
            return;
        }
        if self.tail_len < self.tail_limit || self.tail_start == 0 {
            out.push_str(&String::from_utf8_lossy(&self.tail[..self.tail_len]));
            return;
        }
        out.push_str(&String::from_utf8_lossy(&self.tail[self.tail_start..]));
        out.push_str(&String::from_utf8_lossy(&self.tail[..self.tail_start]));
    }
}

impl Default for HeadTailBuffer {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;
    use std::hint::black_box;
    use std::time::Instant;

    #[test]
    fn default_buffer_drains_losslessly_and_can_be_reused() {
        let mut buf = HeadTailBuffer::new();
        assert_eq!(buf.collect(), "");
        buf.push(b"");
        assert_eq!(buf.collect(), "");
        assert_eq!(buf.collect_bytes(), b"");
        assert_eq!(buf.total(), 0);
        assert!(!buf.truncated());

        buf.push(b"hello");
        buf.push(b"");
        assert_eq!(buf.collect_bytes(), b"hello");
        buf.push(b" world");
        assert_eq!(buf.collect(), "hello world");
        assert!(!buf.truncated());
        assert_eq!(buf.drain_collect_bytes(), b"hello world");
        assert_eq!(buf.collect_bytes(), b"");
        assert_eq!(buf.total(), 0);
        assert!(!buf.truncated());

        let mut lines = String::new();
        for i in 0..10 {
            let line = format!("line {i}\n");
            buf.push(line.as_bytes());
            lines.push_str(&line);
        }
        assert_eq!(buf.total(), lines.len());
        assert_eq!(buf.collect(), lines);
        assert!(!buf.truncated());
    }

    #[test]
    fn retention_is_independent_of_chunk_boundaries() {
        // Each bit cuts the stream after one byte. The oracle reads the
        // original stream, independent of the ring's layout or write cursor.
        let stream = b"abcdefghi";
        for head_limit in 0..=4 {
            for tail_limit in 0..=4 {
                for cuts in 0..1 << (stream.len() - 1) {
                    let mut buf = HeadTailBuffer {
                        head_limit,
                        tail_limit,
                        ..HeadTailBuffer::new()
                    };
                    let mut start = 0;
                    for end in 1..=stream.len() {
                        if end != stream.len() && cuts & (1 << (end - 1)) == 0 {
                            continue;
                        }
                        buf.push(&stream[start..end]);
                        start = end;
                        let head = end.min(head_limit);
                        let tail = head.max(end.saturating_sub(tail_limit));
                        let expected = [&stream[..head], &stream[tail..end]].concat();
                        assert_eq!(
                            (
                                buf.collect_bytes(),
                                buf.collect(),
                                buf.total(),
                                buf.truncated()
                            ),
                            (
                                expected.clone(),
                                String::from_utf8(expected).unwrap(),
                                end,
                                end > head_limit
                            ),
                            "head={head_limit}, tail={tail_limit}, cuts={cuts:b}, end={end}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn exact_head_and_combined_capacity_have_distinct_truncation_flags() {
        let mut buf = HeadTailBuffer {
            head_limit: 10,
            tail_limit: 10,
            ..HeadTailBuffer::new()
        };
        buf.push(b"1234567890");
        assert!(!buf.truncated());
        assert_eq!(buf.collect(), "1234567890");
        assert_eq!(buf.drain_collect_bytes(), b"1234567890");

        buf.push(b"0123456789ABCDEFGHIJ");
        assert_eq!(buf.collect(), "0123456789ABCDEFGHIJ");
        assert_eq!(buf.total(), 20);
        assert!(buf.truncated());
    }

    #[test]
    fn large_chunks_replace_only_the_tail_without_a_marker() {
        let mut buf = HeadTailBuffer {
            head_limit: 20,
            tail_limit: 20,
            ..HeadTailBuffer::new()
        };
        buf.push(&[b'A'; 100]);
        assert!(buf.truncated());
        assert_eq!(buf.collect(), "A".repeat(40));
        buf.push(&[b'B'; 20]);
        buf.push(&[b'C'; 20]);
        assert_eq!(buf.collect(), "A".repeat(20) + &"C".repeat(20));
    }

    #[test]
    fn buffer_circular_tail_preserves_exact_order_after_wrap() {
        let mut buf = HeadTailBuffer {
            head_limit: 0,
            tail_limit: 8,
            ..HeadTailBuffer::new()
        };
        buf.push(b"abcdefgh");
        buf.push(b"ijkl");
        assert!(buf.truncated());
        assert_eq!(buf.collect_bytes(), b"efghijkl");
        assert_eq!(buf.collect(), "efghijkl");
        assert_eq!(buf.drain_collect_bytes(), b"efghijkl");
        assert!(!buf.truncated());
        assert_eq!(buf.total(), 0);
        assert!(buf.collect_bytes().is_empty());

        buf.push(b"1234");
        buf.push(b"5678");
        assert_eq!(buf.collect_bytes(), b"12345678");
    }

    #[test]
    fn buffer_utf8_multibyte_boundary() {
        let mut buf = HeadTailBuffer {
            head_limit: 3,
            tail_limit: 3,
            ..HeadTailBuffer::new()
        };
        buf.push(b"ab");
        buf.push("€".as_bytes());
        assert_eq!(buf.collect_bytes(), "ab€".as_bytes());
        // The head and tail are decoded separately, with lossy substitution.
        assert_eq!(buf.collect(), "ab\u{FFFD}\u{FFFD}\u{FFFD}");
    }

    #[test]
    #[ignore]
    fn bench_push_large_chunks_replaces_tail() {
        let chunk = vec![b'x'; 128 * 1024];
        let iterations = 5_000;
        let started = Instant::now();
        let mut total = 0usize;

        for _ in 0..iterations {
            let mut buf = HeadTailBuffer::new();
            buf.head_limit = 0;
            buf.tail_limit = 64 * 1024;
            for _ in 0..16 {
                buf.push(black_box(&chunk));
            }
            total += black_box(buf.collect_bytes()).len();
        }

        let elapsed = started.elapsed();
        assert_eq!(total, iterations * 64 * 1024);
        println!(
            "head_tail_buffer_push_large_chunks iterations={iterations} chunks_per_iter=16 elapsed_ms={} per_iter_us={:.2}",
            elapsed.as_secs_f64() * 1_000.0,
            elapsed.as_secs_f64() * 1_000_000.0 / iterations as f64
        );
    }

    #[test]
    #[ignore]
    fn bench_push_small_chunks_after_tail_saturation() {
        let chunk = vec![b'x'; 256];
        let iterations = 2_000;
        let started = Instant::now();
        let mut total = 0usize;

        for _ in 0..iterations {
            let mut buf = HeadTailBuffer::new();
            buf.head_limit = 0;
            buf.tail_limit = 64 * 1024;
            buf.push(&vec![b'a'; 64 * 1024]);
            for _ in 0..512 {
                buf.push(black_box(&chunk));
            }
            total += black_box(buf.collect_bytes()).len();
        }

        let elapsed = started.elapsed();
        assert_eq!(total, iterations * 64 * 1024);
        println!(
            "head_tail_buffer_push_small_chunks_after_tail_saturation iterations={iterations} chunks_per_iter=512 elapsed_ms={} per_iter_us={:.2}",
            elapsed.as_secs_f64() * 1_000.0,
            elapsed.as_secs_f64() * 1_000_000.0 / iterations as f64
        );
    }
}
