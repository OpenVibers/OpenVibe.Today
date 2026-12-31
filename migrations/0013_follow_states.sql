-- phase: expand
-- The last follow or unfollow Network announced for a person and a channel owner (network.follow.created/.deleted,
-- the highest revision wins). The reminder job holds no token of the person's, so this is how it learns that they
-- unfollowed: a reminder set as a follower on a followers-only event sends nothing while the row says active = false.
-- Empty until TODAY_FOLLOW_EVENTS=1 subscribes to those topics; with no row the job behaves as before.
CREATE TABLE IF NOT EXISTS today_follow_states (
    follower   text COLLATE "C" NOT NULL,      -- usr_… who follows (or followed)
    target_id  text COLLATE "C" NOT NULL,      -- usr_… the channel owner
    revision   bigint NOT NULL,
    active     boolean NOT NULL,
    changed_at timestamptz,
    PRIMARY KEY (follower, target_id)
);
CREATE INDEX IF NOT EXISTS today_follow_states_target ON today_follow_states (target_id);
