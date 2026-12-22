package com.knowledge.core.entitlement;

import com.knowledge.core.entitlement.error.EntitlementErrorCodes;
import com.knowledge.core.entitlement.error.EntitlementException;
import com.knowledge.core.entitlement.model.EntitlementSnapshot;
import org.junit.jupiter.api.Test;

import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class EntitlementGateTest {

	@Test
	void zeroQuotaIsZeroAndMinusOneIsUnlimited() {
		EntitlementSnapshot snapshot = new EntitlementSnapshot();
		snapshot.getQuotas().put("demo.quota", 0L);
		EntitlementGate gate = gate(snapshot, 60L);

		EntitlementException error = assertThrows(EntitlementException.class,
				() -> gate.requireQuota(1L, "demo.quota", 0L, 1L, null));
		assertEquals(EntitlementErrorCodes.QUOTA_EXCEEDED, error.getCode());
		gate.requireQuota(1L, "demo.quota", 0L, 0L, null);

		EntitlementSnapshot unlimited = new EntitlementSnapshot();
		unlimited.getQuotas().put("demo.quota", -1L);
		gate(unlimited, 60L).requireQuota(1L, "demo.quota", 1_000_000L, 1L, null);
	}

	@Test
	void unknownFeatureIsDenied() {
		EntitlementSnapshot snapshot = new EntitlementSnapshot();
		snapshot.getFeatures().put("demo.feature", true);
		EntitlementGate gate = gate(snapshot, 60L);

		assertTrue(gate.hasFeature(1L, "demo.feature"));
		assertFalse(gate.hasFeature(1L, "demo.unknown"));
	}

	@Test
	void expiredSnapshotBypassesTheCache() {
		EntitlementSnapshot expired = new EntitlementSnapshot();
		expired.setPlanCode("PRO");
		expired.getFeatures().put("demo.feature", true);
		expired.setExpiresAt(System.currentTimeMillis() - 1_000L);
		AtomicInteger calls = new AtomicInteger();
		EntitlementGate gate = new EntitlementGate(userId -> {
			calls.incrementAndGet();
			return expired;
		}, 60L, null);

		gate.resolve(1L);
		gate.resolve(1L);
		assertEquals(2, calls.get(), "an expired snapshot must not be served from cache");
	}

	@Test
	void activeSnapshotIsServedFromCache() {
		EntitlementSnapshot active = new EntitlementSnapshot();
		active.setPlanCode("PRO");
		active.setExpiresAt(System.currentTimeMillis() + 60_000L);
		AtomicInteger calls = new AtomicInteger();
		EntitlementGate gate = new EntitlementGate(userId -> {
			calls.incrementAndGet();
			return active;
		}, 60L, null);

		gate.resolve(1L);
		gate.resolve(1L);
		assertEquals(1, calls.get(), "a live snapshot should stay cached within TTL");
	}

	private EntitlementGate gate(EntitlementSnapshot snapshot, long ttlSeconds) {
		return new EntitlementGate(userId -> snapshot, ttlSeconds, null);
	}
}
