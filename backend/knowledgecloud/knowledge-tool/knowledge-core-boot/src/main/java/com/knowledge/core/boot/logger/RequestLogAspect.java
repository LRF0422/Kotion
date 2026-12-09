package com.knowledge.core.boot.logger;

import lombok.extern.slf4j.Slf4j;
import org.aspectj.lang.ProceedingJoinPoint;
import org.aspectj.lang.annotation.Around;
import org.aspectj.lang.annotation.Aspect;
import org.aspectj.lang.reflect.MethodSignature;
import com.knowledge.core.launch.constant.AppConstant;
import com.knowledge.core.tool.jackson.JsonUtil;
import com.knowledge.core.tool.utils.BeanUtil;
import com.knowledge.core.tool.utils.ClassUtil;
import com.knowledge.core.tool.utils.StringUtil;
import com.knowledge.core.tool.utils.WebUtil;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.context.annotation.Profile;
import org.springframework.core.MethodParameter;
import org.springframework.core.io.InputStreamSource;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.context.request.WebRequest;
import org.springframework.web.multipart.MultipartFile;

import javax.servlet.http.HttpServletRequest;
import javax.servlet.http.HttpServletResponse;
import java.io.InputStream;
import java.lang.reflect.Method;
import java.util.*;
import java.util.concurrent.TimeUnit;

/**
 * Spring boot 控制器 请求日志，方便代码调试
 *
 * @author L.cm
 */
@Slf4j
@Aspect
@AutoConfiguration
@Profile({AppConstant.DEV_CODE, AppConstant.TEST_CODE})
public class RequestLogAspect {

	/**
	 * 单条日志里参数 / 返回值 JSON 的字符上限。agent 的建 run、checkpoint、events
	 * 请求体可达数百 KB，整段同步写控制台时，一旦终端不再读 stdout，请求线程会卡在
	 * 进入控制器之前。
	 */
	private static final int MAX_LOG_JSON_CHARS = 4000;

	/**
	 * AOP 环切 控制器 R 返回值
	 *
	 * @param point JoinPoint
	 * @return Object
	 * @throws Throwable 异常
	 */
	@Around(
		"execution(!static com.knowledge.core.tool.api.R *(..)) && " +
			"(@within(org.springframework.stereotype.Controller) || " +
			"@within(org.springframework.web.bind.annotation.RestController))"
	)
	public Object aroundApi(ProceedingJoinPoint point) throws Throwable {
		MethodSignature ms = (MethodSignature) point.getSignature();
		Method method = ms.getMethod();
		Object[] args = point.getArgs();
		// 请求参数处理
		final Map<String, Object> paraMap = new HashMap<>(16);
		for (int i = 0; i < args.length; i++) {
			// 读取方法参数
			MethodParameter methodParam = ClassUtil.getMethodParameter(method, i);
			// PathVariable 参数跳过
			PathVariable pathVariable = methodParam.getParameterAnnotation(PathVariable.class);
			if (pathVariable != null) {
				continue;
			}
			RequestBody requestBody = methodParam.getParameterAnnotation(RequestBody.class);
			String parameterName = methodParam.getParameterName();
			Object value = args[i];
			// 如果是body的json则是对象
			if (requestBody != null && value != null) {
				paraMap.putAll(BeanUtil.toMap(value));
				continue;
			}
			// 处理参数，文件只记录元数据，绝不触发 getBytes()/流序列化。
			RequestParam requestParam = methodParam.getParameterAnnotation(RequestParam.class);
			String paraName = requestParam != null && StringUtil.isNotBlank(requestParam.value())
					? requestParam.value() : parameterName;
			if (value instanceof HttpServletRequest) {
				paraMap.putAll(((HttpServletRequest) value).getParameterMap());
			} else if (value instanceof WebRequest) {
				paraMap.putAll(((WebRequest) value).getParameterMap());
			} else if (value instanceof MultipartFile) {
				paraMap.put(paraName, summarizeMultipartFile((MultipartFile) value));
			} else if (value instanceof MultipartFile[]) {
				List<Map<String, Object>> files = new ArrayList<>();
				for (MultipartFile file : (MultipartFile[]) value) {
					files.add(summarizeMultipartFile(file));
				}
				paraMap.put(paraName, files);
			} else if (value instanceof Collection && containsMultipartFile((Collection<?>) value)) {
				List<Map<String, Object>> files = new ArrayList<>();
				for (Object item : (Collection<?>) value) {
					if (item instanceof MultipartFile) files.add(summarizeMultipartFile((MultipartFile) item));
				}
				paraMap.put(paraName, files);
			} else if (value instanceof HttpServletResponse || value instanceof InputStream
					|| value instanceof InputStreamSource) {
				// Infrastructure and stream values are intentionally omitted.
			} else {
				paraMap.put(paraName, value);
			}
		}
		HttpServletRequest request = WebUtil.getRequest();
		String requestURI = Objects.requireNonNull(request).getRequestURI();
		String requestMethod = request.getMethod();

		// 构建成一条长 日志，避免并发下日志错乱
		StringBuilder beforeReqLog = new StringBuilder(300);
		// 日志参数
		List<Object> beforeReqArgs = new ArrayList<>();
		beforeReqLog.append("\n\n================  Request Start  ================\n");
		// 打印路由
		beforeReqLog.append("===> {}: {}");
		beforeReqArgs.add(requestMethod);
		beforeReqArgs.add(requestURI);
		// 请求参数
		if (paraMap.isEmpty()) {
			beforeReqLog.append("\n");
		} else {
			beforeReqLog.append(" Parameters: {}\n");
			beforeReqArgs.add(abbreviate(JsonUtil.toJson(paraMap)));
		}
		// 打印请求头
		Enumeration<String> headers = request.getHeaderNames();
		while (headers.hasMoreElements()) {
			String headerName = headers.nextElement();
			String headerValue = isSensitiveHeader(headerName) ? "[REDACTED]" : request.getHeader(headerName);
			beforeReqLog.append("===Headers===  {} : {}\n");
			beforeReqArgs.add(headerName);
			beforeReqArgs.add(headerValue);
		}
		beforeReqLog.append("================  Request End   ================\n");
		// 打印执行时间
		long startNs = System.nanoTime();
		log.info(beforeReqLog.toString(), beforeReqArgs.toArray());
		// aop 执行后的日志
		StringBuilder afterReqLog = new StringBuilder(200);
		// 日志参数
		List<Object> afterReqArgs = new ArrayList<>();
		afterReqLog.append("\n\n================  Response Start  ================\n");
		try {
			Object result = point.proceed();
			// Signed upload targets are bearer credentials and must never enter logs.
			afterReqLog.append("===Result===  {}\n");
			afterReqArgs.add(isSensitiveUploadResponse(requestURI) ? "[REDACTED]" : abbreviate(JsonUtil.toJson(result)));
			return result;
		} finally {
			long tookMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNs);
			afterReqLog.append("<=== {}: {} ({} ms)\n");
			afterReqArgs.add(requestMethod);
			afterReqArgs.add(requestURI);
			afterReqArgs.add(tookMs);
			afterReqLog.append("================  Response End   ================\n");
			log.info(afterReqLog.toString(), afterReqArgs.toArray());
		}
	}

	private static String abbreviate(String json) {
		if (json == null || json.length() <= MAX_LOG_JSON_CHARS) {
			return json;
		}
		return json.substring(0, MAX_LOG_JSON_CHARS) + "...[truncated, " + json.length() + " chars total]";
	}

	private static boolean isSensitiveHeader(String headerName) {
		return "authorization".equalsIgnoreCase(headerName)
				|| "cookie".equalsIgnoreCase(headerName)
				|| "set-cookie".equalsIgnoreCase(headerName);
	}

	private static boolean isSensitiveUploadResponse(String requestURI) {
		return requestURI != null
				&& requestURI.matches(".*/file/upload-sessions/[^/]+/parts/sign/?$");
	}

	private static boolean containsMultipartFile(Collection<?> values) {
		for (Object value : values) {
			if (value instanceof MultipartFile) return true;
		}
		return false;
	}

	private static Map<String, Object> summarizeMultipartFile(MultipartFile file) {
		Map<String, Object> summary = new LinkedHashMap<>();
		summary.put("field", file.getName());
		summary.put("filename", file.getOriginalFilename());
		summary.put("size", file.getSize());
		summary.put("contentType", file.getContentType());
		return summary;
	}

}
