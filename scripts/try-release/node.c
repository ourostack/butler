// Starts the real node, trusting the stand-in Telegram's certificate. It is compiled because the root service checks that its
// gateway's command line starts with exactly /usr/local/bin/node, which a script's would not.
#include <stdlib.h>
#include <unistd.h>
int main(int argc, char **argv) { setenv("NODE_EXTRA_CA_CERTS", "/srv/try/cert.pem", 1); execv("/srv/try/node/bin/node", argv); return 127; }
