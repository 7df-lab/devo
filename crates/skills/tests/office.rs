use devo_skills::{PythonSkill, SkillScope, SkillsManager, SkillsRuntimeConfig};
use pretty_assertions::assert_eq;
use tempfile::TempDir;

#[test]
fn office_skills_are_enabled_and_importable_in_a_fresh_home() {
    let home = TempDir::new().expect("empty Devo home");
    let workspace = TempDir::new().expect("empty workspace");
    let manager = SkillsManager::new(home.path().to_path_buf(), SkillsRuntimeConfig::default());
    let catalog = manager.skills_for_cwd(workspace.path(), /*force_reload*/ true);
    for (name, extension) in [
        ("word", ".docx"),
        ("powerpoint", ".pptx"),
        ("excel", ".xlsx"),
    ] {
        let skill = catalog
            .skills
            .iter()
            .find(|skill| skill.name == name)
            .unwrap_or_else(|| panic!("missing {name}, catalog errors: {:?}", catalog.errors));
        assert_eq!(skill.scope, SkillScope::System);
        assert!(catalog.is_skill_allowed_for_implicit_invocation(skill));
        assert!(skill.description.contains(extension));
        let entry = skill.path_to_skills_md.clone();
        let folder = entry
            .parent()
            .expect("installed skill")
            .join("src")
            .join(name);
        assert_eq!(
            PythonSkill::from_skill(name, &entry),
            Some(PythonSkill {
                skill_path: entry,
                module: name.into(),
                package_dir: folder,
            })
        );
    }
}
