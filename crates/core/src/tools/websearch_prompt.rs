use chrono::Local;

const WEB_SEARCH_PROMPT_TEMPLATE: &str = include_str!("websearch.txt");
pub(crate) const WEB_ATTRIBUTION: &str = include_str!("web_attribution.txt");

pub(crate) fn web_search_prompt() -> String {
    render_web_search_prompt(&Local::now().format("%B %Y").to_string())
}

pub(crate) fn render_web_search_prompt(current_month_year: &str) -> String {
    WEB_SEARCH_PROMPT_TEMPLATE
        .replace("{{currentMonthYear}}", current_month_year)
        .replace("{{sourceAttribution}}", WEB_ATTRIBUTION.trim_end())
}

#[cfg(test)]
mod tests {
    use super::render_web_search_prompt;

    #[test]
    fn citation_rules_stay_with_the_tool_that_returned_each_source() {
        let prompt = render_web_search_prompt("June 2026");
        assert!(prompt.contains("URL rules of the tool that supplied it"));
        assert!(prompt.contains("web_search or web_fetch results without a required format"));
        assert!(prompt.contains("when links are allowed"));
        assert!(prompt.contains("requires native citations"));
        assert!(!prompt.contains("When your answer relies on information retrieved from the web"));
        let fetch = include_str!("webfetch.txt");
        assert!(fetch.contains("For content retrieved by web_fetch"));
        assert!(fetch.contains("Keep other tools' citation rules separate"));
    }

    #[test]
    fn web_search_prompt_renders_current_month_year() {
        let prompt = render_web_search_prompt("June 2026");

        assert!(prompt.contains("The current month is June 2026."));
        assert!(prompt.contains("Source attribution:"));
        assert!(prompt.contains("[Title](URL)"));
        assert!(prompt.contains("If your answer does not use retrieved information"));
        assert!(prompt.contains("Cite only sources actually retrieved and used."));
        assert!(!prompt.contains("Sources:"));
        assert!(!prompt.contains("MUST include"));
        assert!(!prompt.contains("{{currentMonthYear}}"));
        assert!(!prompt.contains("{{sourceAttribution}}"));
    }
}
