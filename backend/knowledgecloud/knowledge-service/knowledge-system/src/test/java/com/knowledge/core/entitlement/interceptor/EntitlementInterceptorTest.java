package com.knowledge.core.entitlement.interceptor;

import com.knowledge.core.entitlement.EntitlementGate;
import com.knowledge.core.entitlement.annotation.RequireEntitlement;
import com.knowledge.core.entitlement.error.EntitlementErrorCodes;
import com.knowledge.core.entitlement.error.EntitlementException;
import com.knowledge.core.entitlement.model.EntitlementSnapshot;
import com.knowledge.core.secure.auth.KnowledgeUserAuthentication;
import com.knowledge.core.tool.KnowledgeUser;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.web.method.HandlerMethod;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class EntitlementInterceptorTest {

	@AfterEach
	void clearSecurityContext() {
		SecurityContextHolder.clearContext();
	}

	@Test
	void deniedAnnotationUsesTheEntitlementErrorCode() throws Exception {
		KnowledgeUser user = new KnowledgeUser();
		user.setUserId(7L);
		user.setTenantId("000000");
		SecurityContextHolder.getContext()
			.setAuthentication(new KnowledgeUserAuthentication(user, "token"));

		EntitlementGate gate = new EntitlementGate(userId -> new EntitlementSnapshot(), 60L, null);
		EntitlementInterceptor interceptor = new EntitlementInterceptor(gate);
		HandlerMethod handler = new HandlerMethod(new DemoController(),
			DemoController.class.getMethod("featureGated"));

		EntitlementException error = assertThrows(EntitlementException.class,
			() -> interceptor.preHandle(null, null, handler));
		assertEquals(EntitlementErrorCodes.ENTITLEMENT_REQUIRED, error.getCode());
		assertEquals("需要升级", error.getMessage());
	}

	@Test
	void handlerWithoutAnnotationIsUntouched() throws Exception {
		EntitlementGate gate = new EntitlementGate(userId -> new EntitlementSnapshot(), 60L, null);
		EntitlementInterceptor interceptor = new EntitlementInterceptor(gate);
		HandlerMethod handler = new HandlerMethod(new DemoController(),
			DemoController.class.getMethod("open"));

		interceptor.preHandle(null, null, handler);
	}

	static class DemoController {

		@RequireEntitlement(value = "demo.feature", message = "需要升级")
		public void featureGated() {
		}

		public void open() {
		}
	}
}
