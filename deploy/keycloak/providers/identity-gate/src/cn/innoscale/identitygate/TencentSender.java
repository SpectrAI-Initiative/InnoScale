package cn.innoscale.identitygate;

import cc.coopersoft.keycloak.phone.providers.constants.TokenCodeType;
import cc.coopersoft.keycloak.phone.providers.exception.MessageSendException;
import cc.coopersoft.keycloak.phone.providers.spi.MessageSenderService;
import cc.coopersoft.keycloak.phone.providers.spi.MessageSenderServiceProviderFactory;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.keycloak.Config;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.KeycloakSessionFactory;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.nio.file.Files;
import java.nio.file.Path;
import java.net.URI;
import java.net.http.*;
import java.security.MessageDigest;
import java.time.*;
import java.util.*;
import static java.nio.charset.StandardCharsets.UTF_8;

/** Tencent SMS v20210111. Keep provider errors and OTPs out of logs. */
public final class TencentSender implements MessageSenderServiceProviderFactory, MessageSenderService {
    private static final String HOST = "sms.tencentcloudapi.com";
    private static final String JSON = "application/json; charset=utf-8";
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final HttpClient HTTP = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
    public String getId() { return "tencent"; }
    public MessageSenderService create(KeycloakSession session) { return this; }
    public void init(Config.Scope config) {}
    public void postInit(KeycloakSessionFactory factory) {}
    public void close() {}

    private static byte[] mac(byte[] key, String text) throws Exception {
        Mac m = Mac.getInstance("HmacSHA256");
        m.init(new SecretKeySpec(key,"HmacSHA256"));
        return m.doFinal(text.getBytes(UTF_8));
    }
    private static String hash(String value) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(value.getBytes(UTF_8)));
    }
    static String authorization(String id, String key, String body, Instant now) throws Exception {
        String date = now.atZone(ZoneOffset.UTC).toLocalDate().toString();
        String scope = date + "/sms/tc3_request";
        String headers = "content-type;host";
        String request = "POST\n/\n\ncontent-type:" + JSON + "\nhost:" + HOST + "\n\n" + headers + "\n" + hash(body);
        String signed = "TC3-HMAC-SHA256\n" + now.getEpochSecond() + "\n" + scope + "\n" + hash(request);
        byte[] signing = mac(mac(mac(("TC3"+key).getBytes(UTF_8),date),"sms"),"tc3_request");
        return "TC3-HMAC-SHA256 Credential="+id+"/"+scope+", SignedHeaders="+headers+
            ", Signature="+HexFormat.of().formatHex(mac(signing,signed));
    }
    static boolean accepted(String body) throws Exception {
        var response = MAPPER.readTree(body).path("Response");
        var statuses = response.path("SendStatusSet");
        return !response.has("Error") && statuses.isArray() && statuses.size()==1
            && "Ok".equals(statuses.get(0).path("Code").asText());
    }
    public void sendSmsMessage(TokenCodeType type,String phone,String code,int expires,String kind) throws MessageSendException {
        try {
            if (phone.matches("1[3-9][0-9]{9}")) phone = "+86"+phone;
            if (!phone.matches("[+]861[3-9][0-9]{9}") || !code.matches("[0-9]{4,8}") || expires < 60)
                throw new IllegalArgumentException();
            var config = MAPPER.readTree(Files.readString(Path.of("/run/secrets/tencent-sms.json")));
            String body = MAPPER.writeValueAsString(Map.of("PhoneNumberSet",List.of(phone),
                "SmsSdkAppId",config.required("app").asText(),"SignName",config.required("sign").asText(),
                "TemplateId",config.required("template").asText(),"TemplateParamSet",List.of(code,String.valueOf(expires/60))));
            Instant now = Instant.now();
            var request = HttpRequest.newBuilder(URI.create("https://"+HOST+"/")).timeout(Duration.ofSeconds(10))
                .header("Content-Type",JSON).header("X-TC-Action","SendSms").header("X-TC-Version","2021-01-11")
                .header("X-TC-Region","ap-guangzhou").header("X-TC-Timestamp",String.valueOf(now.getEpochSecond()))
                .header("Authorization",authorization(config.required("id").asText(),config.required("key").asText(),body,now))
                .POST(HttpRequest.BodyPublishers.ofString(body)).build();
            var response = HTTP.send(request,HttpResponse.BodyHandlers.ofString());
            if (response.statusCode()==200 && accepted(response.body())) return;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } catch (Exception e) {
            // No raw provider response, secret or recipient in application logs.
        }
        throw new MessageSendException(503,"smsDeliveryFailed","SMS delivery failed");
    }
}
