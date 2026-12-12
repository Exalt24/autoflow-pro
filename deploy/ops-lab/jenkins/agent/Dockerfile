FROM jenkins/inbound-agent:latest-jdk21

ARG TERRAFORM_VERSION=1.13.5
USER root
RUN apt-get update && apt-get install -y --no-install-recommends curl unzip ca-certificates \
 && curl -fsSL -o /tmp/tf.zip "https://releases.hashicorp.com/terraform/${TERRAFORM_VERSION}/terraform_${TERRAFORM_VERSION}_linux_amd64.zip" \
 && unzip -q /tmp/tf.zip -d /usr/local/bin && rm /tmp/tf.zip \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /home/jenkins/tf-plugin-cache && chown -R jenkins:jenkins /home/jenkins
USER jenkins
