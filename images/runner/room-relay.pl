#!/usr/bin/perl
# The network of a locked room (see room.sh), with the runner image's own Perl: raw syscalls, no module to install.
#
#   room-relay.pl setup         makes the network of the fresh namespace and prints the method it used
#   room-relay.pl relay METHOD  serves; prints `relay ready` once it listens
#
# Both run with the capabilities of the room's own user namespace. Nothing here reaches outside it except the gateway's
# Unix socket. 127.0.0.1:3130 takes plain bytes (tools that use the proxy variables). Port 3132 takes the TCP and UDP
# of every other tool: the relay finds the address it asked for and asks the gateway for it.
#
# METHOD is `linux` (a local route for every address and nft tproxy, TCP and UDP) or `gvisor` (iptables REDIRECT for
# TCP and a tun device for UDP). `setup` tries them in that order.
use strict;
use warnings;
use Socket;
use IO::Poll qw(POLLIN POLLOUT POLLHUP POLLERR);
use Fcntl;
use Errno qw(EAGAIN);

my $GATEWAY = '/run/agentdesk-gateway/proxy.sock';
my $PROXY_PORT = 3130;
my $CATCH_PORT = 3132;
# A non-loopback address: without one, glibc's AI_ADDRCONFIG hides every IPv4 answer.
my $OWN_ADDRESS = pack('C4', 192, 0, 2, 2);
my $BUFFER_MAX = 262144;

# ---------------------------------------------------------------------------------------------------------------------
# Netlink

# One netlink attribute, padded to 4 bytes.
sub attribute {
  my ($type, $data) = @_;
  my $length = 4 + length $data;
  return pack('SS', $length, $type) . $data . ("\0" x ((4 - $length % 4) % 4));
}

sub nested {
  my ($type, $data) = @_;
  return attribute($type | 0x8000, $data);
}

sub message {
  my ($type, $flags, $body, $sequence) = @_;
  return pack('LSSLL', 16 + length $body, $type, $flags, $sequence || 1, 0) . $body;
}

# Sends messages and dies on any error reply. No reply for half a second is success.
sub talk {
  my ($protocol, $messages, $what) = @_;
  my $kernel = pack('SSLL', 16, 0, 0, 0);
  socket(my $socket, 16, 3, $protocol) or die "$what socket: $!\n";
  bind($socket, $kernel) or die "$what bind: $!\n";
  send($socket, $messages, 0, $kernel) or die "$what send: $!\n";
  my $waiting = '';
  vec($waiting, fileno $socket, 1) = 1;
  my $answered = 0;
  while (!$answered && select(my $readable = $waiting, undef, undef, 0.5) > 0) {
    recv($socket, my $replies, 65536, 0);
    while (length $replies >= 16) {
      my ($length, $type) = unpack('LS', $replies);
      if ($type == 2) {
        my $error = unpack('l', substr($replies, 16, 4));
        if ($error) {
          $! = -$error;
          die "$what: $!\n";
        }
        $answered = 1;
      }
      $replies = substr($replies, ($length + 3) & ~3);
    }
  }
}

sub interface_up {
  my ($name) = @_;
  socket(my $socket, 2, 2, 0) or die "socket: $!\n";
  my $request = pack('a16 s x22', $name, 0);
  ioctl($socket, 0x8913, $request) or die "read the flags of $name: $!\n";
  my (undef, $flags) = unpack('a16 s', $request);
  $request = pack('a16 s x22', $name, $flags | 1);
  ioctl($socket, 0x8914, $request) or die "bring $name up: $!\n";
}

sub interface_index {
  my ($name) = @_;
  socket(my $socket, 2, 2, 0) or die "socket: $!\n";
  my $request = pack('a16 x24', $name);
  ioctl($socket, 0x8933, $request) or die "index of $name: $!\n";
  return (unpack('a16 i', $request))[1];
}

sub add_address {
  my ($prefix, $index) = @_;
  my $body = pack('CCCCL', 2, $prefix, 0, 0, $index) . attribute(2, $OWN_ADDRESS) . attribute(1, $OWN_ADDRESS);
  talk(0, message(20, 0x605, $body), 'address');
}

# A route for every IPv4 address out of one interface.
sub add_default_route {
  my ($type, $table, $scope, $index) = @_;
  my $body = pack('CCCCCCCCL', 2, 0, 0, 0, $table, 4, $scope, $type, 0) . attribute(4, pack('i', $index));
  talk(0, message(24, 0x605, $body), 'route');
}

# ---------------------------------------------------------------------------------------------------------------------
# setup

sub u32 {
  my ($value) = @_;
  return pack('N', $value);
}

# One nft expression.
sub expression {
  my ($name, $data) = @_;
  return nested(1, attribute(1, "$name\0") . nested(2, $data));
}

# nft: accept the relay's own marked replies and loopback; hand every other TCP and UDP packet to the catch port.
sub nft_tproxy {
  my $meta = sub { expression('meta', attribute(2, u32($_[0])) . attribute(1, u32(1))) };
  my $equals = sub { expression('cmp', attribute(1, u32(1)) . attribute(2, u32(0)) . nested(3, attribute(1, $_[0]))) };
  my $accept = expression('immediate', attribute(1, u32(0)) . nested(2, nested(2, attribute(1, u32(1)))));
  my $destination_byte =
    expression('payload', attribute(1, u32(1)) . attribute(2, u32(1)) . attribute(3, u32(16)) . attribute(4, u32(1)));
  my $to_catch_port = expression('immediate', attribute(1, u32(1)) . nested(2, attribute(1, pack('n', $CATCH_PORT))))
    . expression('tproxy', attribute(1, u32(2)) . attribute(3, u32(1)));

  my $sequence = 0;
  my $batch = '';
  my $add = sub {
    my ($type, $flags, $family, $resource, $data) = @_;
    $batch .= message($type, $flags, pack('CCn', $family, 0, $resource) . $data, ++$sequence);
  };
  $add->(0x10, 1, 0, 10, ''); # batch begin
  $add->(0xa00, 0x401, 2, 0, attribute(1, "room\0")); # table
  $add->(0xa03, 0x401, 2, 0, # chain at prerouting
    attribute(1, "room\0") . attribute(3, "pre\0")
      . nested(4, attribute(1, u32(0)) . attribute(2, pack('N', -150 & 0xffffffff)))
      . attribute(5, u32(1)) . attribute(7, "filter\0"));
  for my $rule (
    $meta->(3) . $equals->(pack('L', 1)) . $accept,      # marked
    $destination_byte . $equals->("\x7f") . $accept,     # loopback
    $meta->(16) . $equals->("\x06") . $to_catch_port,    # TCP
    $meta->(16) . $equals->("\x11") . $to_catch_port)    # UDP
  {
    $add->(0xa06, 0xc01, 2, 0, attribute(1, "room\0") . attribute(2, "pre\0") . nested(4, $rule));
  }
  $add->(0x11, 5, 0, 10, ''); # batch end
  talk(12, $batch, 'nft tproxy');
}

# gVisor: iptables REDIRECT of every TCP connection that does not go to loopback.
sub iptables_redirect {
  my $address = sub { pack('C4', split /\./, $_[0]) };
  my $entry = sub {
    my ($match, $target) = @_;
    return $match . pack('LSSLQQ', 0, 112, 112 + length $target, 0, 0, 0) . $target;
  };
  my $any = "\0" x 84;
  my $accept = pack('S a29 C l x4', 40, '', 0, -2);
  my $redirect = pack('S a29 C L L a4 a4 n n x4', 56, 'REDIRECT', 0, 1, 2, "\0" x 4, "\0" x 4, $CATCH_PORT, $CATCH_PORT);
  my $tcp_not_loopback =
      $address->('0.0.0.0') . $address->('127.0.0.0') . $address->('0.0.0.0') . $address->('255.0.0.0')
    . ("\0" x 64) . pack('SCC', 6, 0, 0x10);
  my @entries = (
    $entry->($any, $accept), $entry->($any, $accept), $entry->($tcp_not_loopback, $redirect),
    $entry->($any, $accept), $entry->($any, $accept),
    $entry->($any, pack('S a29 C a30 x2', 64, 'ERROR', 0, 'ERROR')));
  my @offsets = (0);
  push @offsets, $offsets[-1] + length $_ for @entries;
  my $blob = join '', @entries;
  my $counters = "\0" x (16 * 6);
  # struct ipt_replace of the nat table: hook entries, then underflows.
  my $replace = pack('a32 L L L L5 L5 L P', 'nat', 0x1b, 6, length $blob,
    $offsets[0], $offsets[1], 0, $offsets[2], $offsets[4],
    $offsets[0], $offsets[1], 0, $offsets[3], $offsets[4],
    6, $counters) . $blob;
  socket(my $socket, 2, 2, 0) or die "socket: $!\n";
  setsockopt($socket, 0, 64, $replace) or die "iptables nat: $!\n";
}

sub setup {
  interface_up('lo');
  # The rules go first: when nft is refused, no address or route is left behind for the other method.
  if (eval { nft_tproxy(); 1 }) {
    my $loopback = interface_index('lo');
    add_address(32, $loopback);
    add_default_route(2, 255, 254, $loopback); # local 0.0.0.0/0 dev lo table local
    return 'linux';
  }
  warn $@;
  iptables_redirect(); # UDP leaves by the tun the relay opens, TCP is redirected before it gets there
  return 'gvisor';
}

# ---------------------------------------------------------------------------------------------------------------------
# relay

my $poll;
my %connection; # fileno -> { fh, peer, out, in, reof, wshut, handshake, udp }

sub listener {
  my ($type, $address, $port, $transparent) = @_;
  socket(my $socket, 2, $type, 0) or die "socket: $!\n";
  setsockopt($socket, 1, 2, pack('i', 1));
  if ($transparent) {
    setsockopt($socket, 0, 19, pack('i', 1)) or die "IP_TRANSPARENT: $!\n";
    setsockopt($socket, 1, 36, pack('i', 1)) or die "SO_MARK: $!\n";
    setsockopt($socket, 0, 20, pack('i', 1)) if $type == 2; # IP_RECVORIGDSTADDR
  }
  bind($socket, sockaddr_in($port, inet_aton($address))) or die "bind $port: $!\n";
  if ($type == 1) {
    listen($socket, 1024) or die "listen $port: $!\n";
  }
  fcntl($socket, F_SETFL, O_NONBLOCK);
  return $socket;
}

# Reads a connection while its peer has room, and waits to write while it has something to write.
sub want {
  my ($c) = @_;
  my $mask = 0;
  $mask |= POLLIN if !$c->{reof} && (!$c->{peer} || length($c->{peer}{out}) < $BUFFER_MAX);
  $mask |= POLLOUT if length $c->{out} || $c->{wshut} == 1;
  $poll->mask($c->{fh} => $mask);
}

sub add_connection {
  my ($fh, %options) = @_;
  fcntl($fh, F_SETFL, O_NONBLOCK);
  my $c = { fh => $fh, out => '', in => '', reof => 0, wshut => 0, %options };
  $connection{ fileno $fh } = $c;
  want($c);
  return $c;
}

sub drop {
  my $c = shift or return;
  return if $c->{dead}++;
  $poll->remove($c->{fh});
  delete $connection{ fileno $c->{fh} };
  setsockopt($c->{fh}, 1, 13, pack('ii', 1, 0)) if $c->{reset}; # SO_LINGER 0: close with a reset
  close $c->{fh};
}

# Drops a connection and its peer.
sub drop_both {
  my ($c, $reset) = @_;
  my $peer = $c->{peer};
  if ($reset) {
    $c->{reset} = 1;
    $peer->{reset} = 1 if $peer;
  }
  drop($c);
  drop($peer) if $peer;
}

sub gateway {
  socket(my $socket, 1, 1, 0) or return;
  if (!connect($socket, sockaddr_un($GATEWAY))) {
    close $socket;
    return;
  }
  return $socket;
}

sub flush_out {
  my ($c) = @_;
  if (length $c->{out}) {
    my $written = syswrite($c->{fh}, $c->{out});
    if (!defined $written) {
      return if $! == EAGAIN;
      return drop_both($c, 1);
    }
    substr($c->{out}, 0, $written) = '';
  }
  if ($c->{wshut} == 1 && !length $c->{out}) {
    shutdown($c->{fh}, 1);
    $c->{wshut} = 2;
    drop_both($c) if $c->{reof} && $c->{peer} && $c->{peer}{reof} && $c->{peer}{wshut} != 1;
  }
}

sub read_in {
  my ($c) = @_;
  my $read = sysread($c->{fh}, my $bytes, 65536);
  if (!defined $read) {
    return if $! == EAGAIN;
    return drop_both($c, 1);
  }
  my $peer = $c->{peer};
  if (!$read) {
    $c->{reof} = 1;
    return drop_both($c, 1) if $c->{handshake} || $c->{udp};
    $peer->{wshut} = 1;
    flush_out($peer);
  }
  elsif ($c->{handshake}) {
    # The gateway's answer to our CONNECT of a caught connection.
    $c->{in} .= $bytes;
    if ($c->{in} =~ /\r\n\r\n/) {
      return drop_both($c, 1) unless $c->{in} =~ m{^HTTP/1.1 200};
      $c->{in} =~ s/^.*?\r\n\r\n//s;
      $c->{handshake} = 0;
      $peer->{out} .= $c->{in};
      $c->{in} = '';
    }
  }
  elsif ($c->{udp}) {
    # DNS answers: a 2 byte length, then the message.
    $c->{in} .= $bytes;
    # A 200 may come first, as to any CONNECT. No answer is so long that its length reads "HT".
    if ($c->{in} =~ /^HT.*?\r\n\r\n/s) {
      return drop_both($c, 1) unless $c->{in} =~ m{^HTTP/1.1 200};
      $c->{in} =~ s/^.*?\r\n\r\n//s;
    }
    while (length $c->{in} >= 2) {
      my $length = unpack('n', $c->{in});
      last if length $c->{in} < 2 + $length;
      $c->{udp}->(substr($c->{in}, 2, $length));
      substr($c->{in}, 0, 2 + $length) = '';
    }
  }
  else {
    $peer->{out} .= $bytes;
    flush_out($peer) unless $peer->{dead};
  }
  want($c) unless $c->{dead};
  want($peer) if $peer && !$peer->{dead};
}

# A caught TCP connection: ask the gateway for the address it was made to.
sub caught {
  my ($client, $method) = @_;
  my ($port, $address);
  if ($method eq 'gvisor') {
    my $original = getsockopt($client, 0, 80) or return close $client; # SO_ORIGINAL_DST
    (undef, $port, $address) = unpack('S n a4', $original);
  }
  else {
    ($port, $address) = sockaddr_in(getsockname $client);
    setsockopt($client, 1, 36, pack('i', 1));
  }
  my $upstream = gateway();
  if (!$upstream) {
    setsockopt($client, 1, 13, pack('ii', 1, 0));
    return close $client;
  }
  my $near = add_connection($client);
  my $far = add_connection($upstream, handshake => 1, peer => $near);
  $near->{peer} = $far;
  $far->{out} = 'CONNECT ' . inet_ntoa($address) . ":$port HTTP/1.1\r\nX-Room: tcp\r\n\r\n";
  flush_out($far);
  want($near);
  want($far);
}

my %flow; # UDP: one gateway stream per (client, destination)

sub datagram {
  my ($client, $address, $port, $payload, $reply) = @_;
  my $key = "$client|$address|$port";
  my $f = $flow{$key};
  if (!$f || $f->{dead}) {
    my $upstream = gateway() or return;
    $f = $flow{$key} = add_connection($upstream);
    $f->{udp} = $reply;
    $f->{out} = 'CONNECT ' . inet_ntoa($address) . ":$port HTTP/1.1\r\nX-Room: udp\r\n\r\n";
  }
  $f->{used} = time;
  $f->{out} .= pack('n', length $payload) . $payload if length $f->{out} < $BUFFER_MAX;
  flush_out($f);
  want($f) unless $f->{dead};
}

sub checksum {
  my ($data) = @_;
  $data .= "\0" if length($data) % 2;
  my $sum = 0;
  $sum += $_ for unpack('n*', $data);
  $sum = ($sum >> 16) + ($sum & 0xffff) while $sum >> 16;
  return ~$sum & 0xffff;
}

# gVisor: the tun that every packet without a loopback route leaves by.
sub open_tun {
  sysopen(my $tun, '/dev/net/tun', O_RDWR | O_NONBLOCK) or die "open /dev/net/tun: $!\n";
  my $request = pack('a16 s x22', 'tun0', 0x1001); # IFF_TUN | IFF_NO_PI
  ioctl($tun, 0x400454ca, $request) or die "TUNSETIFF: $!\n";
  my $index = interface_index('tun0');
  # A refused step here is only logged: not every kernel takes each of them.
  eval { interface_up('tun0'); 1 } or warn $@;
  socket(my $socket, 2, 2, 0) or die "socket: $!\n";
  my $mtu = pack('a16 i x20', 'tun0', 65535);
  if (!ioctl($socket, 0x8922, $mtu)) {
    warn "SIOCSIFMTU: $!\n";
    my $link = pack('CxSiLL', 0, 0, $index, 0, 0) . attribute(4, pack('L', 65535));
    eval { talk(0, message(19, 5, $link), 'mtu'); 1 } or warn $@;
  }
  add_address(24, $index);
  add_default_route(1, 254, 0, $index);
  return $tun;
}

sub relay {
  my ($method) = @_;
  $SIG{PIPE} = 'IGNORE';
  $poll = IO::Poll->new;

  my $plain = listener(1, '127.0.0.1', $PROXY_PORT);
  $poll->mask($plain => POLLIN);
  my $linux = $method eq 'linux';
  my $tcp = listener(1, $linux ? '0.0.0.0' : '127.0.0.1', $CATCH_PORT, $linux);
  $poll->mask($tcp => POLLIN);

  my ($udp, $tun, %reply_socket, $recvmsg);
  if ($linux) {
    $udp = listener(2, '0.0.0.0', $CATCH_PORT, 1);
    $poll->mask($udp => POLLIN);
    # Core Perl has no recvmsg, which IP_ORIGDSTADDR needs: the raw syscall.
    $recvmsg = `uname -m` =~ /aarch64/ ? 212 : 47;
  }
  else {
    $tun = open_tun();
    $poll->mask($tun => POLLIN);
  }

  syswrite(STDOUT, "relay ready $method\n");
  my $swept = time;
  while (1) {
    $poll->poll(5);
    for my $fh ($poll->handles(POLLIN | POLLOUT | POLLHUP | POLLERR)) {
      my $events = $poll->events($fh);
      if ($fh == $plain) {
        while (accept(my $client, $plain)) {
          setsockopt($client, 6, 1, pack('i', 1)); # TCP_NODELAY
          my $upstream = gateway();
          if (!$upstream) {
            close $client;
            next;
          }
          my $near = add_connection($client);
          my $far = add_connection($upstream, peer => $near);
          $near->{peer} = $far;
        }
        next;
      }
      if ($fh == $tcp) {
        while (accept(my $client, $tcp)) {
          setsockopt($client, 6, 1, pack('i', 1)); # TCP_NODELAY
          caught($client, $method);
        }
        next;
      }
      if ($udp && $fh == $udp) {
        for (1 .. 64) {
          my $buffer = "\0" x 65536;
          my $from = "\0" x 16;
          my $control = "\0" x 64;
          my $iov = pack('P Q', $buffer, 65536);
          my $header = pack('P L x4 P Q P Q i x4', $from, 16, $iov, 1, $control, 64, 0);
          my $length = syscall($recvmsg, fileno($udp), $header, 0x40); # MSG_DONTWAIT
          last if $length < 0;
          my ($client_port, $client_address) = sockaddr_in($from);
          my ($port, $address) = (unpack('Q i i S n a4', $control))[4, 5];
          my $destination = "$address|$port";
          my $client = pack("a*", $from); # a copy: the kernel writes these buffers behind Perl
          datagram("$client_address|$client_port", $address, $port, substr($buffer, 0, $length), sub {
            my $socket = $reply_socket{$destination};
            if (!$socket) {
              # The answer must come from the address the client sent to.
              socket($socket, 2, 2, 0) or return;
              setsockopt($socket, 1, 2, pack('i', 1));
              setsockopt($socket, 0, 19, pack('i', 1));
              setsockopt($socket, 1, 36, pack('i', 1));
              bind($socket, sockaddr_in($port, $address)) or warn "udp bind: $!\n";
              $reply_socket{$destination} = $socket;
            }
            send($socket, $_[0], 0, $client);
          });
        }
        next;
      }
      if ($tun && $fh == $tun) {
        for (1 .. 64) {
          my $read = sysread($tun, my $packet, 65536);
          last if !$read;
          my ($version_length, $protocol, $source, $target) = unpack('C x8 C x2 a4 a4', $packet);
          next if $version_length >> 4 != 4 || $protocol != 17; # IPv4 UDP only
          my $header_length = ($version_length & 15) * 4;
          my ($source_port, $target_port, $udp_length) = unpack('n3', substr($packet, $header_length));
          my $payload = substr($packet, $header_length + 8, $udp_length - 8);
          datagram("$source|$source_port", $target, $target_port, $payload, sub {
            my ($answer) = @_;
            my $segment = pack('n4', $target_port, $source_port, 8 + length $answer, 0) . $answer;
            my $sum = checksum($target . $source . pack('n2', 17, length $segment) . $segment) || 0xffff;
            substr($segment, 6, 2) = pack('n', $sum);
            my $ip = pack('C2 n3 C2 n a4 a4', 0x45, 0, 20 + length $segment, 0, 0x4000, 64, 17, 0, $target, $source);
            substr($ip, 10, 2) = pack('n', checksum($ip));
            syswrite($tun, $ip . $segment);
          });
        }
        next;
      }
      my $c = $connection{ fileno $fh } or next;
      flush_out($c) if $events & POLLOUT;
      next if $c->{dead};
      read_in($c) if $events & (POLLIN | POLLHUP | POLLERR);
      next if $c->{dead};
      want($c);
      want($c->{peer}) if $c->{peer} && !$c->{peer}{dead};
    }
    if (time - $swept > 10) {
      $swept = time;
      for my $key (keys %flow) {
        my $f = $flow{$key};
        if ($f->{dead} || time - $f->{used} > 60) {
          drop($f);
          delete $flow{$key};
        }
      }
    }
  }
}

my ($mode, $method) = @ARGV;
if (@ARGV == 1 && $mode eq 'setup') {
  print setup(), "\n";
}
elsif (@ARGV == 2 && $mode eq 'relay' && ($method eq 'linux' || $method eq 'gvisor')) {
  relay($method);
}
else {
  die "usage: room-relay.pl setup|relay METHOD\n";
}
