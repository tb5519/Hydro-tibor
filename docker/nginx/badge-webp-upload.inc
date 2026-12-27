        # Install inside OneByOne's existing "location ^~ /" proxy block.
        # Allow multipart overhead. Hydro checks one WebP file up to 100 MiB.
        location ~ ^/(?:d/[^/]+/)?(?:domain/)?badge/[0-9]+/background-webp/?$ {
            client_max_body_size 101m;
            proxy_pass http://127.0.0.1:8888;
        }
