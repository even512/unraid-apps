FROM alpine@sha256:f5116ed4606f3eb015dd4a8e28cb9b351476dc0ad4bc6e9f93b19cec130cdf03
RUN x=$(curl -s https://example.com/a) && echo "$x"
