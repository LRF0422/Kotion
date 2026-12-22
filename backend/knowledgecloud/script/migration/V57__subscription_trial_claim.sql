-- ============================================================
-- V57: one trial per user
--
-- The grant log alone cannot guarantee "trial once" under concurrent
-- requests (two requests can both pass the count check). A claim row with
-- user_id as primary key makes the claim atomic: INSERT IGNORE succeeds
-- exactly once per user, in the same transaction as the trial grant.
-- ============================================================

CREATE TABLE IF NOT EXISTS subscription_trial_claim (
    user_id     BIGINT   NOT NULL COMMENT '用户ID',
    create_time DATETIME NULL DEFAULT CURRENT_TIMESTAMP COMMENT '试用领取时间',
    PRIMARY KEY (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='订阅试用领取记录（每用户至多一行）';

-- Carry over trials granted before this migration so existing users cannot
-- claim a second trial.
INSERT IGNORE INTO subscription_trial_claim (user_id, create_time)
SELECT user_id, MIN(create_time)
FROM subscription_grant_log
WHERE source = 'TRIAL' AND is_deleted = 0
GROUP BY user_id;
