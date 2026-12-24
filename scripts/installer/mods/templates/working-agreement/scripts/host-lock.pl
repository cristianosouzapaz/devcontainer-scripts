# Holds one of the mod's host locks: one of its N slots, each a kernel flock on a permanent slot file `<lock>.s<k>`, taken first
# come, first served through a queue of ticket files that each waiter keeps flocked for as long as it lives. A slot dies with its
# holder, so no reader ever judges a lock by its age.
#
#   perl host-lock.pl wait <lock> <id> [--slots <n>] [--wait <s>] [--watch <dir>] [--kill-group <file>] [--renames]
#       Queues for one of the lock's <n> slots (default 1) under <id> and holds it until this process ends. Only the head, the first
#       live ticket that holds no slot, takes one, and only while fewer than its own <n> slot files are flocked: a waiter is never
#       overtaken, and a count lowered below the holders admits nobody until fewer than that many hold. It takes the lowest free k,
#       then marks its ticket with it. Prints `pid <pid>` first, so its caller can end it
#       with SIGTERM, then, with --renames, `ticket <path>`, its ticket, then one line per event: `pos <n> <m>` (n-th of m in the queue), `locked`,
#       `timeout` (the wait ran out before the lock), and `poke`
#       (the watched directory's entries changed, or, while it waits for the lock, a second passed with no other poke). It ends when its parent is gone, on SIGTERM, SIGINT or SIGHUP,
#       or once its stdout is closed; the kernel frees the lock and the ticket in any case, SIGKILL included.
#       With --renames, while it holds the lock it renames for its caller: a request file `<ticket>.mv` holding the source, the
#       target and `end`, one per line, is renamed by this process, which holds the flock through the rename, so no rename lands
#       once the lock is lost; it removes the request first, then renames and prints `renamed` or `rename-failed <reason>`, so a
#       request still present once this process ended was never acted on. A request file
#       `<ticket>.ln`, of the same shape, hard-links the source to the target, never over an existing one, and prints `linked` or
#       `link-failed <reason>`. A rename of the ticket onto itself is a ping: answered only while this process holds the lock.
#       With --kill-group, a holder writes a pointer `<lock>.s<k>.kg` beside its slot file naming the group record file before it prints `locked`; once it
#       ends it stops that group (group-stop.pl) before it lets the lock go, so a command its dead session started never overlaps
#       the next holder's, and removes the pointer once the group is proven gone. When it is not, it prints
#       `group-survived <pgid> <reason>` and keeps the pointer.
#       Any holder that takes a slot whose pointer exists first stops the group it names: once that group is gone it removes the
#       dead run's working files and the pointer; otherwise it prints `group-unknown <pgid> <reason>` once, leaves that slot refused
#       and takes another, ending without the lock only once all <n> are refused. A head also reaps every unflocked slot k >= <n>
#       that carries a pointer, naming a refused one the same way, never waiting on it.
#   perl host-lock.pl list <lock>
#       Prints the live queue: one `held <id>` line per flocked slot file, in slot order, naming the live ticket marked with that
#       slot, or an empty id while none is; then `wait <id>` for every other live ticket, in arrival order. A slot counts as held
#       by its flock alone, so one whose ticket vanished stays held.
#   perl host-lock.pl held <lock>
#       Prints one holder id per flocked slot, as list does, and exits 0 while any slot is held; exits 1 while none is.
#
# Only perl-base modules are used. Nothing forks, and perl opens every fd above stderr close-on-exec, so no child ever
# inherits the lock. The lock lives on a local filesystem: flock over a network filesystem is not supported.
use strict;
use warnings;
use Fcntl qw(:flock O_RDWR O_CREAT O_EXCL);
use POSIX qw(EEXIST ENOENT);
use File::Basename qw(basename dirname);

BEGIN {
	my $dir = dirname(__FILE__);
	$dir = "./$dir" unless $dir =~ m{^/};
	require "$dir/group-stop.pl";
}

# why: an orphan check, a poke and a lock attempt each wait at most this long, so a dead parent frees the lock within about a second.
my $tick = 0.25;
my $ticket_pattern = qr/^\d{12}$/;
# why: how often a holder serving renames looks for a request, so a publish's rename waits only this long.
my $rename_tick = 0.01;
# why: a watched state can change with no entry renamed, a file rewritten in place, so a waiter is poked at least this often to read it again.
my $heartbeat_ticks = 4;

my %state = (ticket => undef, staged => undef, kill_group => undef, pointer => undef, slot => undef, slot_handle => undef);

# fail <message>: prints the message on stderr and exits 2.
sub fail {
	my ($message) = @_;
	print STDERR "host-lock: $message\n";
	cleanup();
	exit 2;
}

# say_line <text>: prints one event line, unbuffered.
sub say_line {
	my ($text) = @_;
	print STDOUT "$text\n";
}

# nap: sleeps one tick.
sub nap { select(undef, undef, undef, $tick) }

# open_rw <path>: opens a file for reading and writing, creating it, or returns undef when it is gone.
sub open_rw {
	my ($path, $is_created) = @_;
	my $flags = O_RDWR | ($is_created ? O_CREAT : 0);
	my $handle;
	return sysopen($handle, $path, $flags, 0666) ? $handle : undef;
}

# ensure_dir <path>: creates a directory unless it exists.
sub ensure_dir {
	my ($path) = @_;
	mkdir $path or $! == EEXIST or fail("cannot create $path: $!");
}

# next_sequence <lock>: draws the next arrival number from the counter beside the lock, under its own flock.
sub next_sequence {
	my ($lock) = @_;
	my $handle = open_rw("$lock.seq", 1) or fail("cannot open $lock.seq: $!");
	flock($handle, LOCK_EX) or fail("cannot lock $lock.seq: $!");
	my $text = <$handle> // '0';
	my $value = ($text =~ /^(\d+)/ ? $1 : 0) + 1;
	seek($handle, 0, 0);
	truncate($handle, 0);
	print {$handle} "$value\n";
	close($handle);
	return $value;
}

# read_ticket <handle>: reads a ticket's id, its first line, and the slot its second line marks it as holding, or undef.
sub read_ticket {
	my ($handle) = @_;
	seek($handle, 0, 0);
	my $id = <$handle> // '';
	my $mark = <$handle> // '';
	chomp $id;
	chomp $mark;
	return ($id, $mark =~ /^held (\d+)$/ ? $1 : undef);
}

# live_tickets <queue> <own>: lists the live tickets in arrival order as [name, id, slot] triples, slot undef for a waiter, removing each one whose owner is gone.
# Notes: a ticket nobody holds a flock on belongs to a process that ended, so it is removed at once, with no age judgement.
sub live_tickets {
	my ($queue, $own) = @_;
	my $dir;
	# why: a queue never made holds no ticket; any other error leaves the queue unknown, which is never an empty one.
	if (!opendir($dir, $queue)) {
		return () if $! == ENOENT;
		fail("cannot read $queue: $!");
	}
	my @names = sort grep { $_ =~ $ticket_pattern } readdir($dir);
	closedir($dir);
	my @live;
	for my $name (@names) {
		my $path = "$queue/$name";
		if (defined $own && $name eq $own->{name}) {
			push @live, [$name, $own->{id}, $state{slot}];
			next;
		}
		my $handle = open_rw($path, 0);
		if (!$handle) {
			next if $! == ENOENT;
			fail("cannot open $path: $!");
		}
		if (flock($handle, LOCK_EX | LOCK_NB)) {
			unlink $path, "$path.mv", "$path.ln";
			close($handle);
			next;
		}
		push @live, [$name, read_ticket($handle)];
		close($handle);
	}
	return @live;
}

# slot_indexes <lock>: lists the k of every slot file the lock has, in order.
sub slot_indexes {
	my ($lock) = @_;
	my $dir;
	# why: a directory never made holds no slot; any other error leaves the holders unknown, which is never a free lock.
	if (!opendir($dir, dirname($lock))) {
		return () if $! == ENOENT;
		fail('cannot read ' . dirname($lock) . ": $!");
	}
	my $base = basename($lock);
	my @indexes = sort { $a <=> $b } map { /^\Q$base\E\.s(\d+)$/ ? $1 : () } readdir($dir);
	closedir($dir);
	return @indexes;
}

# is_slot_held <lock> <k>: tells whether some process holds the slot, without waiting for it.
sub is_slot_held {
	my ($lock, $slot) = @_;
	my $path = "$lock.s$slot";
	my $handle = open_rw($path, 0);
	# why: a slot file never made has no holder; any other error leaves the holder unknown, which is never a free slot.
	if (!$handle) {
		return 0 if $! == ENOENT;
		fail("cannot open $path: $!");
	}
	my $is_free = flock($handle, LOCK_SH | LOCK_NB);
	close($handle);
	return !$is_free;
}

# held_slots <lock>: lists the k of every flocked slot file, in order, this process's own included.
sub held_slots {
	my ($lock) = @_;
	return grep { (defined $state{slot} && $_ == $state{slot}) || is_slot_held($lock, $_) } slot_indexes($lock);
}

# take_ticket <lock> <id>: joins the queue with a flocked ticket, staged under a name no sweep reads, then renamed into place.
# Notes: the staged name is the arrival number, unique across pid namespaces sharing the directory, where a pid is not.
sub take_ticket {
	my ($lock, $id) = @_;
	my $queue = "$lock.q";
	ensure_dir($queue);
	my $name = sprintf('%012d', next_sequence($lock));
	my $staged = "$queue/.new-$name";
	my $handle;
	sysopen($handle, $staged, O_RDWR | O_CREAT | O_EXCL, 0666) or fail("cannot create $staged: $!");
	$state{staged} = $staged;
	flock($handle, LOCK_EX | LOCK_NB) or fail("cannot lock $staged: $!");
	print {$handle} "$id\n";
	$handle->flush();
	rename($staged, "$queue/$name") or fail("cannot queue $name: $!");
	$state{staged} = undef;
	$state{ticket} = { path => "$queue/$name", name => $name, id => $id, handle => $handle };
	return $state{ticket};
}

# signature <dir>: names a directory's entries, so a change in them reads as a poke whatever the clock's resolution.
sub signature {
	my ($path) = @_;
	return '' unless defined $path;
	opendir(my $dir, $path) or return '-';
	my $names = join("\0", sort grep { $_ ne '.' && $_ ne '..' } readdir($dir));
	closedir($dir);
	return $names;
}

# write_pointer <pointer> <record>: names the held work's group record beside the lock, written whole by a rename.
sub write_pointer {
	my ($pointer, $record) = @_;
	open(my $handle, '>', "$pointer.tmp") or fail("cannot write $pointer.tmp: $!");
	print {$handle} "$record\n";
	close($handle) or fail("cannot write $pointer.tmp: $!");
	rename("$pointer.tmp", $pointer) or fail("cannot write $pointer: $!");
}

# reap <slot file>: stops the group a dead holder's pointer beside the slot file names, then removes its run's working files and the pointer.
# Returns: nothing once the pointer is gone or never existed, or (<pgid>, <reason>) while its group is not proven gone.
# Notes: only a record under the mod's runs directory, beside this lock's records directory, is acted on; any other is unknown.
sub reap {
	my ($slot_file) = @_;
	my $pointer = "$slot_file.kg";
	open(my $handle, '<', $pointer) or return ();
	my $record = <$handle> // '';
	close($handle);
	chomp $record;
	my $runs = dirname(dirname($slot_file)) . '/runs';
	return ('-', "its pointer $pointer names $record, not a group record under $runs") unless $record =~ /\.pgid$/ && dirname($record) eq $runs;
	my ($outcome, $pgid, $reason) = GroupStop::stop($record);
	return ($pgid, "$reason (pointer $pointer)") unless $outcome eq 'gone';
	GroupStop::remove_run_files($record);
	unlink $pointer;
	return ();
}

# cleanup: stops the held work's command group, removes this process's ticket; the kernel drops the flocks as the process exits.
sub cleanup {
	if (defined $state{slot} && defined $state{kill_group}) {
		my ($outcome, $pgid, $reason) = GroupStop::stop($state{kill_group});
		if ($outcome eq 'gone') {
			GroupStop::remove_run_files($state{kill_group});
			unlink $state{pointer} if defined $state{pointer};
		}
		else { local $SIG{PIPE} = 'IGNORE'; print STDOUT "group-survived $pgid $reason\n" }
	}
	$state{kill_group} = undef;
	unlink $state{staged} if defined $state{staged};
	unlink $state{ticket}{path}, "$state{ticket}{path}.mv", "$state{ticket}{path}.ln" if defined $state{ticket};
	$state{ticket} = undef;
}

# finish: cleans up and exits 0.
sub finish {
	cleanup();
	exit 0;
}

# parse_options <args>: reads the wait mode's options.
sub parse_options {
	my %options;
	while (@_) {
		my $name = shift;
		if ($name eq '--renames') {
			$options{renames} = 1;
			next;
		}
		fail("unknown option $name") unless $name =~ /^--(wait|watch|kill-group|slots)$/;
		fail("$name needs a value") unless @_;
		$options{$1} = shift;
	}
	return \%options;
}

# read_request <path>: reads a complete request file's source and target, or returns nothing while it is absent or still being written.
sub read_request {
	my ($request) = @_;
	open(my $handle, '<', $request) or return;
	my @lines = <$handle>;
	close($handle);
	chomp @lines;
	return unless @lines == 3 && $lines[2] eq 'end';
	return @lines[0, 1];
}

# serve_rename <ticket>: renames or links what the ticket's request files ask while this process holds the lock, then reports it.
# Notes: a request still being written has no `end` line yet, so it is left for the next look; the caller has one request live at a
# time. The request is removed before it is acted on, so one still present once this process ended was never acted on.
sub serve_rename {
	my ($ticket) = @_;
	my @renamed = read_request("$ticket->{path}.mv");
	if (@renamed && unlink("$ticket->{path}.mv")) {
		my $is_renamed = rename($renamed[0], $renamed[1]);
		say_line($is_renamed ? 'renamed' : "rename-failed $!");
	}
	my @linked = read_request("$ticket->{path}.ln");
	return unless @linked && unlink("$ticket->{path}.ln");
	my $is_linked = link($linked[0], $linked[1]);
	say_line($is_linked ? 'linked' : "link-failed $!");
}

# wait_mode <lock> <id> <options>: queues for the lock, then holds it until this process ends.
sub wait_mode {
	my ($lock, $id, @rest) = @_;
	fail('wait needs <lock> <id>') unless defined $id && length $id;
	fail('an id is one line') if $id =~ /\n/;
	my $options = parse_options(@rest);
	my $slots = $options->{slots} // 1;
	fail('--slots needs an integer of at least 1') unless $slots =~ /^\d+$/ && $slots >= 1;
	$state{kill_group} = $options->{'kill-group'};
	my $parent = getppid();
	$SIG{$_} = \&finish for qw(TERM INT HUP PIPE);
	$| = 1;
	say_line("pid $$");
	my %refused;
	my $own = take_ticket($lock, $id);
	say_line("ticket $own->{path}") if $options->{renames};
	my $started = time();
	my $watched = signature($options->{watch});
	my $quiet = 0;
	my $shown = '';
	my $is_locked = 0;
	while (1) {
		finish() if getppid() != $parent;
		if (defined $options->{watch}) {
			my $now = signature($options->{watch});
			$quiet = $is_locked ? 0 : $quiet + 1;
			if ($now ne $watched || $quiet >= $heartbeat_ticks) {
				$watched = $now;
				$quiet = 0;
				say_line('poke');
			}
		}
		if ($is_locked) {
			# why: a rename request waits on this look, so a holder that serves them looks often while it holds, which is only as long as its caller's work.
			if ($options->{renames}) {
				serve_rename($own);
				select(undef, undef, undef, $rename_tick);
				next;
			}
			nap();
			next;
		}
		my @live = live_tickets("$lock.q", $own);
		my ($index) = grep { $live[$_][0] eq $own->{name} } 0 .. $#live;
		fail("this waiter's ticket $own->{name} is gone") unless defined $index;
		my $position = sprintf('pos %d %d', $index + 1, scalar @live);
		if ($position ne $shown) {
			$shown = $position;
			say_line($position);
		}
		my ($head) = grep { !defined $live[$_][2] } 0 .. $#live;
		my $slot = $head == $index ? take_slot($lock, $slots, \%refused) : undef;
		# why: only the slots this waiter may take count, so a refused slot at or above its count never ends a waiter that has a free one.
		finish() if !defined $slot && (grep { $_ < $slots } keys %refused) >= $slots;
		if (defined $slot) {
			if (defined $options->{'kill-group'}) {
				write_pointer("$lock.s$slot.kg", $options->{'kill-group'});
				$state{pointer} = "$lock.s$slot.kg";
			}
			# why: readers name each slot's holder by this mark, never by arrival order, which a ticket re-created under a lower number breaks.
			seek($own->{handle}, 0, 2);
			print {$own->{handle}} "held $slot\n";
			$own->{handle}->flush();
			$is_locked = 1;
			$state{slot} = $slot;
			say_line('locked');
			next;
		}
		if (defined $options->{wait} && time() - $started >= $options->{wait}) {
			say_line('timeout');
			finish();
		}
		nap();
	}
}

# take_slot <lock> <n> <refused>: takes the lowest slot below n that is neither flocked nor refused, while fewer than n slot files
# are flocked, reaping each pointer it meets first; returns its k, or undef while none is free.
# Notes: the slot's flock is kept for the life of this process. A slot whose pointer's group is not proven gone is refused: its
# line is printed once, and this waiter never takes it while its pointer stays. Unflocked slots at or above n are reaped too, never waited on.
sub take_slot {
	my ($lock, $slots, $refused) = @_;
	# why: a pointer removed by hand, the documented recovery, makes its slot available again.
	delete $refused->{$_} for grep { !-e "$lock.s$_.kg" } keys %$refused;
	my @held = held_slots($lock);
	return undef unless @held < $slots;
	my %is_held = map { $_ => 1 } @held;
	for my $slot (grep { $_ >= $slots && !$is_held{$_} && !$refused->{$_} } slot_indexes($lock)) {
		my @report = reap_free_slot($lock, $slot);
		next unless @report;
		$refused->{$slot} = 1;
		say_line("group-unknown $report[0] $report[1]");
	}
	for my $slot (0 .. $slots - 1) {
		next if $refused->{$slot} || $is_held{$slot};
		my $handle = open_rw("$lock.s$slot", 1) or fail("cannot open $lock.s$slot: $!");
		next unless flock($handle, LOCK_EX | LOCK_NB);
		my @report = reap("$lock.s$slot");
		if (@report) {
			close($handle);
			$refused->{$slot} = 1;
			say_line("group-unknown $report[0] $report[1]");
			next;
		}
		$state{slot_handle} = $handle;
		return $slot;
	}
	return undef;
}

# reap_free_slot <lock> <k>: reaps a pointer beside a slot this waiter will never take, holding the slot's flock while it does.
# Returns: nothing once the pointer is gone or absent or the slot is held, or (<pgid>, <reason>) while its group is not proven gone.
sub reap_free_slot {
	my ($lock, $slot) = @_;
	return () unless -e "$lock.s$slot.kg";
	my $handle = open_rw("$lock.s$slot", 0) or return ();
	return () unless flock($handle, LOCK_EX | LOCK_NB);
	my @report = reap("$lock.s$slot");
	close($handle);
	return @report;
}

# slot_holders <lock> <live>: names the holder of each flocked slot, in slot order, by the live ticket marked with it or an empty id.
sub slot_holders {
	my ($lock, @live) = @_;
	my %by_slot = map { defined $_->[2] ? ($_->[2] => $_->[1]) : () } @live;
	return map { $by_slot{$_} // '' } held_slots($lock);
}

# list_mode <lock>: prints the live queue, the holders first.
sub list_mode {
	my ($lock) = @_;
	my @live = live_tickets("$lock.q", undef);
	# why: a held slot is never listed as free, even while no live ticket names its holder.
	say_line("held $_") for slot_holders($lock, @live);
	say_line("wait $_->[1]") for grep { !defined $_->[2] } @live;
	exit 0;
}

# held_mode <lock>: prints each held slot's holder id, empty while no live ticket names it, and exits 1 while none is held.
sub held_mode {
	my ($lock) = @_;
	my @holders = slot_holders($lock, live_tickets("$lock.q", undef));
	exit 1 unless @holders;
	say_line($_) for @holders;
	exit 0;
}

my ($mode, $lock, @args) = @ARGV;
fail('usage: host-lock.pl wait|list|held <lock> ...') unless defined $mode && defined $lock && length $lock;
wait_mode($lock, @args) if $mode eq 'wait';
list_mode($lock) if $mode eq 'list';
held_mode($lock) if $mode eq 'held';
fail("unknown mode $mode");
