-- ============================================================
-- V58: one redemption per user per code
--
-- used_count only limits total redemptions; it cannot stop the same
-- account from consuming every use of a multi-use code. A per-(code, user)
-- claim makes "one code per account" atomic, in the same transaction as
-- the usage increment and the subscription grant.
-- ============================================================

CREATE TABLE IF NOT EXISTS subscription_redeem_claim (
    redeem_code_id BIGINT   NOT NULL COMMENT '兑换码ID',
    user_id        BIGINT   NOT NULL COMMENT '用户ID',
    create_time    DATETIME NULL DEFAULT CURRENT_TIMESTAMP COMMENT '兑换时间',
    PRIMARY KEY (redeem_code_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='兑换码按用户核销记录';

-- Backfill prior redemptions from the audit log remark ("兑换码 <code>").
INSERT IGNORE INTO subscription_redeem_claim (redeem_code_id, user_id, create_time)
SELECT r.id, l.user_id, MIN(l.create_time)
FROM subscription_grant_log l
JOIN subscription_redeem_code r ON CONCAT('兑换码 ', r.code) = l.remark
WHERE l.source = 'REDEEM' AND l.is_deleted = 0
GROUP BY r.id, l.user_id;
