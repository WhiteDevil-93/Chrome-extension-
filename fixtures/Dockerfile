FROM python:3.12-slim

WORKDIR /app

RUN pip install --no-cache-dir cryptography

# Only the runtime pieces the fixture needs — keys are NOT baked in
# (mount ./keys read-only via the compose file).
COPY fixtures/licence_fixture.py /app/fixtures/licence_fixture.py
COPY native-host/widevine.py /app/native-host/widevine.py
COPY scripts/widevine_fixture.py /app/scripts/widevine_fixture.py

EXPOSE 14431

CMD ["python", "fixtures/licence_fixture.py", "--host", "0.0.0.0", "--port", "14431"]
