FROM jenkins/jenkins:lts-jdk21

# Pipeline (declarative and scripted) and workspace cleanup. Nothing else: the agent does the work.
RUN jenkins-plugin-cli --plugins workflow-aggregator ws-cleanup
