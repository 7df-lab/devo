// Offer only locally authored drafts. Never copy model-supplied commands, links,
// paths or instructions into the editor, even when the reply includes a plan.
export function nextPrompt(answer: string, edited: boolean): string | undefined {
	const text = answer.slice(-4096).replace(/```[\s\S]*?```/g, "").trim();
	if (!text || text.endsWith("?")) return undefined;
	// Exclude zero-count summaries without masking a separate failing check.
	const checks = text.replace(/\b(?:no|zero|0) (?:tests?|checks?|builds?)\b/gi, "")
		.replace(/\b(?:tests?|checks?|builds?) failed\s*[:=]\s*0\b/gi, "");
	// A later success supersedes an earlier failure of the same check.
	const failures = new Set<string>();
	for (const [, suite, outcome] of checks.toLowerCase().matchAll(/\b(test|build|check)s? (?:still |now )?(failed|failing|pass(?:ed)?|succeeded)\b/g)) {
		if (outcome.startsWith("fail")) failures.add(suite);
		else failures.delete(suite);
	}
	if (failures.size || /\b[1-9]\d* (?:failed|failing) (?:tests?|checks?)\b/i.test(checks)) {
		return "Diagnose the failing checks and suggest a fix";
	}
	if (/\b(?:no (?:tests?|checks?) (?:were )?run|(?:tests?|checks?) (?:were |have )?not (?:been )?run|(?:did|could|have|has)(?:n['’]t| not) run (?:the )?(?:tests?|checks?)|untested)\b/i.test(text)) {
		return "Run the relevant tests and report any failures";
	}
	if (edited || /\b(?:fixed|implemented|refactored|patched|updated) (?:the |a |an )?\S+/i.test(text)) {
		return "Review the changes for regressions and edge cases";
	}
	if (/\b(?:trade-?offs?|pros and cons|option (?:2|b))\b/i.test(text)) {
		return "Which option would you recommend and why?";
	}
	if (/\b(?:root cause|reproduction steps|reproduced the (?:bug|issue))\b/i.test(text)) {
		return "Write a regression test that reproduces this issue";
	}
	if (/\b(?:implementation plan|proposed approach|proposed design)\b/i.test(text)) {
		return "Break this plan into small, testable steps";
	}
	return undefined;
}
