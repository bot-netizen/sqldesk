# The SQLDesk stream demo's event generator: ghcr.io/bot-netizen/sqldesk-stream-demo.
#
# Only the generator. The broker is Redpanda's own image, which compose.yaml
# and kubernetes.yaml run beside it -- see README.md.

# Python classes for the two Protobuf topics, generated from the same .proto
# files people upload, so the bytes and the files cannot disagree.
FROM python:3.13-slim AS protos
RUN pip install --no-cache-dir grpcio-tools==1.70.0
COPY demo/schemas /schemas
RUN mkdir /generated \
 && python -m grpc_tools.protoc -I /schemas --python_out=/generated \
      /schemas/shipment.proto /schemas/refund.proto /schemas/common/money.proto

FROM python:3.13-slim
RUN pip install --no-cache-dir \
      confluent-kafka==2.10.0 \
      fastavro==1.10.0 \
      protobuf==5.29.3
WORKDIR /demo
COPY demo/generate.py /demo/
COPY demo/schemas /demo/schemas
COPY --from=protos /generated /demo/generated
RUN useradd --uid 1000 demo
USER demo
ENV PYTHONUNBUFFERED=1
# The schema files, for the topics that carry no registry header.
EXPOSE 8088
LABEL org.opencontainers.image.source="https://github.com/bot-netizen/sqldesk" \
      org.opencontainers.image.description="Kafka events in every format SQLDesk streams read, for trying SQLDesk streams" \
      org.opencontainers.image.licenses="Apache-2.0"
CMD ["python", "/demo/generate.py"]
