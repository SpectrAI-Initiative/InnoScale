# InnoScale 身份镜像：Keycloak + 登录主题 + 身份插件，一起版本管理。
#
# 构建请用 build.sh（它会先把 themes/ 和 providers/ 放进构建上下文，再 build）。
# 运行时不挂载任何主题目录 —— 发布物就是镜像本身，回滚 = 换回上一个 tag。
ARG KEYCLOAK_VERSION=26.8.2
FROM quay.io/keycloak/keycloak:${KEYCLOAK_VERSION}

# 主题（innoscale / innoscale-email / innoscale-phone）与插件 jar。
COPY providers/ /opt/keycloak/providers/
COPY themes/ /opt/keycloak/themes/

# 预构建：插件与主题在启动时不编译，离线环境也能起。
RUN /opt/keycloak/bin/kc.sh build --db=mysql

ENTRYPOINT ["/opt/keycloak/bin/kc.sh"]
