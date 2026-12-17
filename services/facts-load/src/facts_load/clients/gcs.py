"""GCS: write a stream to an object, read an object back as a stream."""

from __future__ import annotations

from collections.abc import Iterable
from typing import IO, Any

from google.cloud import storage  # type: ignore[attr-defined]


class GcsClient:
    def __init__(self, *, project_id: str, bucket: str) -> None:
        self._bucket = storage.Client(project=project_id).bucket(bucket)
        self.bucket_name = bucket

    def uri(self, name: str) -> str:
        return f"gs://{self.bucket_name}/{name}"

    def write_chunks(self, name: str, chunks: Iterable[bytes], *, content_type: str) -> None:
        blob = self._bucket.blob(name, chunk_size=32 * 1024 * 1024)
        with blob.open("wb", content_type=content_type) as out:
            for chunk in chunks:
                out.write(chunk)

    def write_bytes(self, name: str, data: bytes, *, content_type: str) -> None:
        self._bucket.blob(name).upload_from_string(data, content_type=content_type)

    def open_read(self, name: str) -> IO[Any]:
        return self._bucket.blob(name, chunk_size=32 * 1024 * 1024).open("rb")  # type: ignore[no-any-return]
