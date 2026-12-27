//! Direct companion to patch-load-into-empty. AutoCommit can compute a complete
//! diff even if Automerge::load_incremental_log_patches emitted no events (#42).
use automerge::{
    transaction::{CommitOptions, Transactable},
    ActorId, AutoCommit, Automerge, PatchLog, ReadDoc, ScalarValue, TextEncoding, ROOT,
};

#[test]
#[allow(deprecated)] // Pin actor IDs for the test history, as in the adapter.
fn incremental_log_reconstructs_empty_and_nonempty_loads() -> Result<(), Box<dyn std::error::Error>>
{
    let mut source = AutoCommit::new().with_actor(ActorId::from([0xaa]))?;
    source.put(ROOT, "n", ScalarValue::counter(1))?;
    let list = source.put_object(ROOT, "l", automerge::ObjType::List)?;
    source.insert(&list, 0, "x")?;
    let text = source.put_object(ROOT, "t", automerge::ObjType::Text)?;
    source.splice_text(&text, 0, 0, "hi")?;
    source.commit_with(CommitOptions::default().with_time(0));
    let mut target = Automerge::new().with_actor(ActorId::from([0xbb]))?;

    for stage in ["empty", "nonempty"] {
        let bytes = if stage == "empty" {
            source.save()
        } else {
            source.increment(ROOT, "n", 2)?;
            source.splice_text(&text, 2, 0, "!")?;
            source.commit_with(CommitOptions::default().with_time(0));
            source.save_incremental()
        };
        let mut view = target.hydrate(None);
        let mut log = PatchLog::active();
        target.load_incremental_log_patches(&bytes, &mut log)?;
        assert_eq!(target.get_heads(), source.get_heads(), "{stage} load");
        let expected = source.hydrate(ROOT, None)?;
        assert_eq!(target.hydrate(None), expected, "{stage} load");
        assert_ne!(view, expected, "{stage} must change the view");
        view.apply_patches(
            TextEncoding::platform_default(),
            target.make_patches(&mut log),
        )?;
        assert_eq!(view, expected, "{stage} load: replaying PatchLog");
    }
    Ok(())
}
